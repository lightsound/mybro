//! CRX3 package parsing, publisher-signature verification, and extraction
//! for the Chrome-compatibility install route.
//!
//! A CRX3 file is a protobuf header followed by a zip archive. The header
//! carries `sha256_with_rsa` proofs; the signed message is the literal
//! `"CRX3 SignedData\x00"`, the little-endian length of the signed header
//! data, that data, and the zip bytes. The Chrome extension id is the first
//! sixteen bytes of the SHA-256 of the publisher's public key rendered as
//! the letters a–p, and the signed header data carries the same id, so a
//! proof is only accepted when its signature verifies AND its key reproduces
//! the claimed id. That binds the package to the store identity without any
//! network trust decision of our own: whoever holds the publisher key is the
//! only party that can produce a file this verifier accepts for that id.
//!
//! This module is used only by the Chrome-compat install route. The scoped
//! user-selected-package path keeps refusing CRX input entirely.

#[cfg(test)]
use std::fs;
use std::path::Path;

use rsa::pkcs8::DecodePublicKey as _;
use rsa::traits::PublicKeyParts as _;
use rsa::{Pkcs1v15Sign, RsaPublicKey};
use sha2::{Digest as _, Sha256};

use crate::ext_package::{self, Extraction, refuse};

/// The signed CRX input is bounded before it is parsed; the caps are
/// generous against real store packages (Bitwarden 2026.11.2 ships a 35 MB
/// CRX unpacking to 119 MB) while still bounding decompression work.
pub(crate) const MAX_CRX_BYTES: u64 = 256 << 20;
pub(crate) const MAX_CRX_WRITTEN: u64 = 256 << 20;
const MAX_HEADER_BYTES: usize = 1 << 20;

pub(crate) type Result<T> = std::result::Result<T, String>;

/// The verified facts of a CRX3 file. `zip_offset` indexes the input bytes.
#[derive(Clone, Debug)]
pub(crate) struct VerifiedCrx {
    /// The Chrome extension id, 32 letters a–p.
    pub extension_id: String,
    /// SHA-256 of the zip payload — the publisher-signed bytes consent binds.
    pub zip_sha256: String,
    /// Offset of the zip payload inside the input bytes.
    pub zip_offset: usize,
    /// Bit size of the publisher key whose proof verified.
    pub key_bits: u32,
    /// How many RSA proofs the header carried.
    pub rsa_proofs: usize,
}

fn varint(buf: &[u8], pos: &mut usize) -> Result<u64> {
    let mut result = 0u64;
    let mut shift = 0u32;
    loop {
        let Some(&byte) = buf.get(*pos) else {
            return refuse("the CRX header is truncated");
        };
        *pos += 1;
        result |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return Ok(result);
        }
        shift += 7;
        if shift >= 64 {
            return refuse("the CRX header holds an overlong varint");
        }
    }
}

/// A length as the four little-endian bytes CRX3 stores it in.
fn le_len(len: usize) -> Result<[u8; 4]> {
    u32::try_from(len)
        .map(u32::to_le_bytes)
        .map_err(|_| "the CRX header is longer than the format allows".to_owned())
}

/// Minimal protobuf wire reader returning each length-delimited field as
/// `(field_number, bytes)`. Varint and fixed-width fields are skipped;
/// groups are obsolete and refused.
fn length_delimited_fields(buf: &[u8]) -> Result<Vec<(u64, &[u8])>> {
    let mut fields = Vec::new();
    let mut pos = 0usize;
    while pos < buf.len() {
        let tag = varint(buf, &mut pos)?;
        let (number, wire) = (tag >> 3, tag & 7);
        if number == 0 {
            return refuse("the CRX header holds a zero field number");
        }
        match wire {
            0 => {
                varint(buf, &mut pos)?;
            }
            1 => {
                pos = pos
                    .checked_add(8)
                    .filter(|p| *p <= buf.len())
                    .ok_or("the CRX header is truncated")?
            }
            2 => {
                let length = usize::try_from(varint(buf, &mut pos)?)
                    .map_err(|_| "the CRX header is truncated")?;
                let end = pos
                    .checked_add(length)
                    .ok_or("the CRX header is truncated")?;
                let field = buf.get(pos..end).ok_or("the CRX header is truncated")?;
                fields.push((number, field));
                pos = end;
            }
            5 => {
                pos = pos
                    .checked_add(4)
                    .filter(|p| *p <= buf.len())
                    .ok_or("the CRX header is truncated")?
            }
            _ => return refuse("the CRX header holds an unsupported protobuf field"),
        }
    }
    Ok(fields)
}

/// The Chrome extension id of a public key: the first sixteen bytes of its
/// SHA-256, each nibble rendered as a letter a–p.
pub(crate) fn extension_id_of_key(public_key: &[u8]) -> String {
    let hash = Sha256::digest(public_key);
    let mut id = String::with_capacity(32);
    for byte in hash.iter().take(16) {
        id.push((b'a' + (byte >> 4)) as char);
        id.push((b'a' + (byte & 0xf)) as char);
    }
    id
}

const SIGNED_MESSAGE_PREFIX: &[u8] = b"CRX3 SignedData\x00";

fn emit_varint(mut v: u64, out: &mut Vec<u8>) {
    loop {
        let byte = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}

fn emit_field(number: u64, value: &[u8], out: &mut Vec<u8>) {
    emit_varint(number << 3 | 2, out);
    emit_varint(value.len() as u64, out);
    out.extend(value);
}

/// Packs zip bytes into a CRX3 file signed with `private_key`, reversing
/// the exact wire format `verify` parses.
///
/// Harness tooling: the chrome-route evidence harness installs probe
/// packages through the production verification path, which requires real
/// signatures. The publisher key is generated per probe package and thrown
/// away; nothing about this makes verification weaker, it only produces
/// files the verifier accepts.
///
/// # Errors
///
/// Fails if `private_key` cannot encode its public half or sign, which a
/// valid RSA key always can, or if the header outgrows the format's 32-bit
/// length.
pub fn pack_crx(zip: &[u8], private_key: &rsa::RsaPrivateKey) -> Result<Vec<u8>> {
    use rsa::pkcs8::EncodePublicKey as _;
    let public_der = private_key
        .to_public_key()
        .to_public_key_der()
        .map_err(|error| format!("the public key could not be encoded: {error}"))?
        .as_bytes()
        .to_vec();
    let id_bytes: Vec<u8> = Sha256::digest(&public_der)
        .iter()
        .take(16)
        .copied()
        .collect();
    let mut signed_data = Vec::new();
    emit_field(1, &id_bytes, &mut signed_data);

    let mut signed = Sha256::new();
    signed.update(SIGNED_MESSAGE_PREFIX);
    signed.update(le_len(signed_data.len())?);
    signed.update(&signed_data);
    signed.update(zip);
    let signature = private_key
        .sign(Pkcs1v15Sign::new::<Sha256>(), &signed.finalize())
        .map_err(|error| format!("the package could not be signed: {error}"))?;

    let mut proof = Vec::new();
    emit_field(1, &public_der, &mut proof);
    emit_field(2, &signature, &mut proof);
    let mut header = Vec::new();
    emit_field(2, &proof, &mut header);
    emit_field(10000, &signed_data, &mut header);

    let mut out = b"Cr24".to_vec();
    out.extend(3u32.to_le_bytes());
    out.extend(le_len(header.len())?);
    out.extend(header);
    out.extend(zip);
    Ok(out)
}

/// Parses and verifies a CRX3 file. Refuses anything malformed, anything
/// without a signed-data claim, and any package whose RSA proofs all fail
/// either signature verification or the id binding. ECDSA proofs are
/// tolerated but never relied on.
pub(crate) fn verify(bytes: &[u8]) -> Result<VerifiedCrx> {
    if bytes.len() as u64 > MAX_CRX_BYTES {
        return refuse("the CRX package is larger than 256 MB");
    }
    if !bytes.starts_with(b"Cr24") {
        return refuse("not a CRX package");
    }
    let get32 = |at: usize| -> Result<u32> {
        bytes
            .get(at..at + 4)
            .and_then(|b| <[u8; 4]>::try_from(b).ok())
            .map(u32::from_le_bytes)
            .ok_or_else(|| "the CRX header is truncated".to_owned())
    };
    if get32(4)? != 3 {
        return refuse("only CRX3 packages are supported");
    }
    let header_len = get32(8)? as usize;
    if header_len > MAX_HEADER_BYTES {
        return refuse("the CRX header is unreasonably large");
    }
    let zip_offset = 12usize
        .checked_add(header_len)
        .filter(|end| *end < bytes.len())
        .ok_or("the CRX header is truncated")?;
    let (Some(header), Some(zip)) = (bytes.get(12..zip_offset), bytes.get(zip_offset..)) else {
        return refuse("the CRX header is truncated");
    };
    if !zip.starts_with(b"PK\x03\x04") && !zip.starts_with(b"PK\x05\x06") {
        return refuse("the CRX payload is not a zip archive");
    }

    let mut rsa_proofs: Vec<&[u8]> = Vec::new();
    let mut signed_header_data: Option<&[u8]> = None;
    for (number, value) in length_delimited_fields(header)? {
        match number {
            2 => rsa_proofs.push(value),
            10000 => signed_header_data = Some(value),
            _ => {}
        }
    }
    let Some(signed_header_data) = signed_header_data else {
        return refuse("the CRX package carries no signed data");
    };
    let mut claimed_id: Option<&[u8]> = None;
    for (number, value) in length_delimited_fields(signed_header_data)? {
        if number == 1 {
            claimed_id = Some(value);
        }
    }
    let Some(claimed_id) = claimed_id.filter(|id| id.len() == 16) else {
        return refuse("the CRX package carries no valid extension id claim");
    };
    if rsa_proofs.is_empty() {
        return refuse("the CRX package carries no RSA signature proof");
    }

    let zip_sha256 = hex(&Sha256::digest(zip));
    let mut signed = Sha256::new();
    signed.update(SIGNED_MESSAGE_PREFIX);
    signed.update(le_len(signed_header_data.len())?);
    signed.update(signed_header_data);
    signed.update(zip);
    let digest = signed.finalize();

    let Some(key_bits) = verifying_key_bits(&rsa_proofs, &digest, claimed_id)? else {
        return refuse("no CRX signature verifies against the claimed extension id");
    };
    Ok(VerifiedCrx {
        extension_id: claimed_id_ascii(claimed_id),
        zip_sha256,
        zip_offset,
        key_bits,
        rsa_proofs: rsa_proofs.len(),
    })
}

/// The key size of the first RSA proof whose signature verifies `digest` and
/// whose key is the one the claimed extension id was made from; `None` when
/// no proof does both. A proof that is malformed, or whose key is outside
/// 2048 to 8192 bits, is passed over.
fn verifying_key_bits(
    rsa_proofs: &[&[u8]],
    digest: &[u8],
    claimed_id: &[u8],
) -> Result<Option<u32>> {
    for proof in rsa_proofs {
        let mut public_key_bytes: Option<&[u8]> = None;
        let mut signature: Option<&[u8]> = None;
        for (number, value) in length_delimited_fields(proof)? {
            match number {
                1 => public_key_bytes = Some(value),
                2 => signature = Some(value),
                _ => {}
            }
        }
        let (Some(key_bytes), Some(signature)) = (public_key_bytes, signature) else {
            continue;
        };
        let Ok(key) = RsaPublicKey::from_public_key_der(key_bytes) else {
            continue;
        };
        let bits = key.n().bit_width();
        if !(2048..=8192).contains(&bits) {
            continue;
        }
        if key
            .verify(Pkcs1v15Sign::new::<Sha256>(), digest, signature)
            .is_err()
        {
            continue;
        }
        if extension_id_of_key(key_bytes).as_bytes() != claimed_id_ascii(claimed_id).as_bytes() {
            continue;
        }
        return Ok(Some(bits));
    }
    Ok(None)
}

fn claimed_id_ascii(id: &[u8]) -> String {
    let mut out = String::with_capacity(32);
    for byte in id {
        out.push((b'a' + (byte >> 4)) as char);
        out.push((b'a' + (byte & 0xf)) as char);
    }
    out
}

/// Lowercase hex, two digits a byte.
pub(crate) fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// Verifies a CRX3 file and extracts its zip payload into `dest` with the
/// Chrome-compat caps, excluding `*.map` sourcemaps (reported, never
/// written; the publisher-signed hash in `VerifiedCrx` still binds them).
/// The tree is sealed and moved into place exactly as `ext_package::unpack`
/// does for the scoped route. Test-only convenience: production staging
/// normalizes and prepares between extraction and sealing, so it uses
/// `extract_verified_crx` directly.
#[cfg(test)]
pub(crate) fn unpack_crx(bytes: &[u8], dest: &Path) -> Result<(VerifiedCrx, Extraction)> {
    let parent = dest.parent().ok_or("no parent directory")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temp = parent.join(ext_package::temporary_name());
    let done = extract_verified_crx(bytes, &temp)
        .and_then(|outcome| ext_package::seal_and_place(&temp, dest).map(|()| outcome));
    if done.is_err() {
        let _ = ext_package::remove_tree(&temp);
    }
    done
}

/// Verifies a CRX3 file and extracts its zip payload into `temp` WITHOUT
/// sealing or moving it: the chrome-compat staging flow normalizes and
/// validates the tree before `ext_package::seal_and_place` finishes it.
/// `temp` must not exist yet; on error the partial tree is removed.
pub(crate) fn extract_verified_crx(bytes: &[u8], temp: &Path) -> Result<(VerifiedCrx, Extraction)> {
    let verified = verify(bytes)?;
    let zip = bytes
        .get(verified.zip_offset..)
        .ok_or("the CRX header is truncated")?;
    let outcome = ext_package::extract_with(zip, temp, MAX_CRX_WRITTEN, true)
        .and_then(|report| ext_package::check_manifest(temp).map(|()| report));
    match outcome {
        Ok(report) => Ok((verified, report)),
        Err(error) => {
            let _ = ext_package::remove_tree(temp);
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rsa::RsaPrivateKey;
    use std::io::{Cursor, Write as _};
    use zip::write::{SimpleFileOptions, ZipWriter};

    fn zip_bytes(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, data) in files {
            zip.start_file(
                *name,
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated),
            )
            .unwrap();
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn field(number: u64, value: &[u8]) -> Vec<u8> {
        let mut out = encode_varint(number << 3 | 2);
        out.extend(encode_varint(value.len() as u64));
        out.extend(value);
        out
    }

    fn encode_varint(mut v: u64) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let byte = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                out.push(byte);
                return out;
            }
            out.push(byte | 0x80);
        }
    }

    struct Keyring {
        private: RsaPrivateKey,
        public_der: Vec<u8>,
    }

    fn generate() -> Keyring {
        let mut rng = rand::rng();
        let private = RsaPrivateKey::new(&mut rng, 2048).unwrap();
        let public_der = rsa::pkcs8::EncodePublicKey::to_public_key_der(&private.to_public_key())
            .unwrap()
            .as_bytes()
            .to_vec();
        Keyring {
            private,
            public_der,
        }
    }

    fn sign(keyring: &Keyring, zip: &[u8], signed_header_data: &[u8]) -> Vec<u8> {
        let mut signed = Sha256::new();
        signed.update(SIGNED_MESSAGE_PREFIX);
        signed.update(le_len(signed_header_data.len()).unwrap());
        signed.update(signed_header_data);
        signed.update(zip);
        keyring
            .private
            .sign(Pkcs1v15Sign::new::<Sha256>(), &signed.finalize())
            .unwrap()
    }

    fn crx3(keyring: &Keyring, zip: &[u8], corrupt: impl FnOnce(&mut Vec<u8>)) -> Vec<u8> {
        let id_bytes: Vec<u8> = Sha256::digest(&keyring.public_der)[..16].to_vec();
        let signed_data = field(1, &id_bytes);
        let signature = sign(keyring, zip, &signed_data);
        let mut proof = field(1, &keyring.public_der);
        proof.extend(field(2, &signature));
        let mut header = field(2, &proof);
        header.extend(field(10000, &signed_data));
        let mut out = b"Cr24".to_vec();
        out.extend(3u32.to_le_bytes());
        out.extend(le_len(header.len()).unwrap());
        out.extend(header);
        out.extend(zip);
        corrupt(&mut out);
        out
    }

    const MANIFEST: (&str, &[u8]) = (
        "manifest.json",
        br#"{"manifest_version":3,"name":"x","version":"1"}"#,
    );

    #[test]
    fn pack_crx_roundtrips_through_verify() {
        let keyring = generate();
        let zip = zip_bytes(&[MANIFEST]);
        let bytes = pack_crx(&zip, &keyring.private).unwrap();
        let verified = verify(&bytes).unwrap();
        assert_eq!(
            verified.extension_id,
            extension_id_of_key(&keyring.public_der)
        );
        let expected_zip = Sha256::digest(&zip);
        assert_eq!(verified.zip_sha256, hex(&expected_zip));
        assert_eq!(&bytes[verified.zip_offset..], zip.as_slice());
    }

    #[test]
    fn verifies_a_wellformed_crx3_and_recovers_the_chrome_id() {
        let keyring = generate();
        let zip = zip_bytes(&[MANIFEST]);
        let bytes = crx3(&keyring, &zip, |_| {});
        let verified = verify(&bytes).unwrap();
        assert_eq!(
            verified.extension_id,
            extension_id_of_key(&keyring.public_der)
        );
        assert_eq!(verified.extension_id.len(), 32);
        assert!(
            verified
                .extension_id
                .chars()
                .all(|c| ('a'..='p').contains(&c))
        );
        assert_eq!(verified.key_bits, 2048);
        assert_eq!(verified.zip_sha256, hex(&Sha256::digest(&zip)));
        assert_eq!(&bytes[verified.zip_offset..], zip.as_slice());
    }

    #[test]
    fn extension_id_nibble_encoding_matches_the_known_bitwarden_shape() {
        // dd6242a10f4158cdbd88807a0d32b1b1 is the SHA-256 prefix of the real
        // publisher key; rendered per-nibble it is the store id.
        let raw: Vec<u8> = (0..16)
            .map(|i| {
                [
                    0xdd, 0x62, 0x42, 0xa1, 0x0f, 0x41, 0x58, 0xcd, 0xbd, 0x88, 0x80, 0x7a, 0x0d,
                    0x32, 0xb1, 0xb1,
                ][i]
            })
            .collect();
        // claimed_id_ascii renders raw id bytes, extension_id_of_key renders a key hash;
        // both use the same nibble alphabet, so check the mapping directly.
        assert_eq!(claimed_id_ascii(&raw), "nngceckbapebfimnlniiiahkandclblb");
    }

    #[test]
    fn refuses_tampered_zip_bytes() {
        let keyring = generate();
        let zip = zip_bytes(&[MANIFEST]);
        let len = zip.len();
        let bytes = crx3(&keyring, &zip, move |out| {
            let last = out.len() - 1;
            out[last] ^= 1;
            let _ = len;
        });
        assert_eq!(
            verify(&bytes).unwrap_err(),
            "no CRX signature verifies against the claimed extension id"
        );
    }

    #[test]
    fn refuses_a_proof_key_that_does_not_match_the_claimed_id() {
        let keyring = generate();
        let other = generate();
        let zip = zip_bytes(&[MANIFEST]);
        // Sign with `other` but claim the id of `keyring`: the signature
        // verifies yet the binding must fail. Build by hand.
        let id_bytes: Vec<u8> = Sha256::digest(&keyring.public_der)[..16].to_vec();
        let signed_data = field(1, &id_bytes);
        let signature = sign(&other, &zip, &signed_data);
        let mut proof = field(1, &other.public_der);
        proof.extend(field(2, &signature));
        let mut header = field(2, &proof);
        header.extend(field(10000, &signed_data));
        let mut out = b"Cr24".to_vec();
        out.extend(3u32.to_le_bytes());
        out.extend(le_len(header.len()).unwrap());
        out.extend(header);
        out.extend(&zip);
        assert_eq!(
            verify(&out).unwrap_err(),
            "no CRX signature verifies against the claimed extension id"
        );
    }

    #[test]
    fn refuses_crx2_and_non_crx() {
        let zip = zip_bytes(&[MANIFEST]);
        let mut v2 = b"Cr24".to_vec();
        v2.extend(2u32.to_le_bytes());
        v2.extend(zip.iter().take(64));
        assert_eq!(verify(&v2).unwrap_err(), "only CRX3 packages are supported");
        assert_eq!(verify(b"not a crx").unwrap_err(), "not a CRX package");
    }

    #[test]
    fn unpack_crx_extracts_and_excludes_sourcemaps() {
        let keyring = generate();
        let zip = zip_bytes(&[
            MANIFEST,
            ("worker.js", b"self.onmessage=()=>{}"),
            ("worker.js.map", b"{\"mappings\":[]}"),
            ("dir/nested.map", b"{}"),
        ]);
        let bytes = crx3(&keyring, &zip, |_| {});
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("out");
        let (verified, report) = unpack_crx(&bytes, &dest).unwrap();
        assert_eq!(verified.key_bits, 2048);
        assert!(dest.join("worker.js").exists());
        assert!(!dest.join("worker.js.map").exists());
        assert!(!dest.join("dir/nested.map").exists());
        assert_eq!(report.excluded.len(), 2);
        assert!(
            report
                .excluded
                .iter()
                .any(|(name, _)| name == "worker.js.map")
        );
        assert_eq!(report.written_files, 2);
    }

    /// End-to-end verification and extraction of the real Bitwarden store
    /// package. Not part of the default lane: the 35 MB artifact is spike
    /// tooling, fetched by the download script, never committed. Run with
    /// the env var set; prints the extraction report with --nocapture.
    #[test]
    fn verifies_real_bitwarden_crx_when_present() {
        let Ok(path) = std::env::var("MYBRO_SPIKE_BITWARDEN_CRX") else {
            return;
        };
        let bytes = fs::read(path).unwrap();
        let started = std::time::Instant::now();
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("out");
        let (verified, report) = unpack_crx(&bytes, &dest).unwrap();
        assert_eq!(verified.extension_id, "nngceckbapebfimnlniiiahkandclblb");
        assert_eq!(verified.rsa_proofs, 2);
        let excluded_bytes: u64 = report.excluded.iter().map(|(_, size)| size).sum();
        eprintln!(
            "real-crx: key_bits={} written_files={} written_bytes={} excluded_files={} excluded_bytes={} elapsed={:?}",
            verified.key_bits,
            report.written_files,
            report.written_bytes,
            report.excluded.len(),
            excluded_bytes,
            started.elapsed(),
        );
        assert!(dest.join("manifest.json").exists());
        assert!(report.written_bytes < MAX_CRX_WRITTEN);
    }
}
