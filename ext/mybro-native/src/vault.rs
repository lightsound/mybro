//! Password-vault core: exact-origin canonicalization, keychain identity and
//! the non-secret never-save store. This module deliberately knows nothing
//! about TypeScript or page-message plumbing; secrets enter it only as owned
//! native values and never appear in errors, logs or metadata reads.

use std::{
    collections::{HashSet, VecDeque},
    fs,
    io::Write as _,
    net::IpAddr,
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

use core_foundation::{
    array::CFArray,
    base::{CFType, TCFType as _},
    boolean::CFBoolean,
    data::CFData,
    dictionary::CFDictionary,
    number::CFNumber,
    string::CFString,
};
use core_foundation_sys::{
    base::{CFGetTypeID, CFTypeRef, OSStatus},
    dictionary::CFDictionaryRef,
    string::CFStringRef,
};
use security_framework_sys::{
    base::{errSecDuplicateItem, errSecItemNotFound, errSecSuccess},
    item::{
        kSecAttrAccount, kSecAttrAuthenticationType, kSecAttrLabel, kSecAttrPath, kSecAttrPort,
        kSecAttrProtocol, kSecAttrSecurityDomain, kSecAttrServer, kSecClass,
        kSecClassInternetPassword, kSecMatchLimit, kSecMatchLimitAll, kSecReturnAttributes,
        kSecReturnData, kSecValueData,
    },
    keychain_item::{SecItemAdd, SecItemCopyMatching, SecItemDelete, SecItemUpdate},
};
use serde_json::json;
use url::Url;
use zeroize::Zeroizing;

// Modern SecItem dictionaries use CFString protocol/authentication constants,
// not the legacy numeric SecProtocolType/SecAuthenticationType OSType values.
// security-framework-sys 2.17 does not export these two public statics yet.
unsafe extern "C" {
    static kSecAttrProtocolHTTP: CFStringRef;
    static kSecAttrProtocolHTTPS: CFStringRef;
    static kSecAttrAuthenticationTypeHTMLForm: CFStringRef;
}

pub(crate) const MAX_USERNAME_CHARS: usize = 512;
pub(crate) const MAX_PASSWORD_CHARS: usize = 1024;
pub(crate) const PENDING_TTL: Duration = Duration::from_mins(5);

/// The internet-password security domain is mybro's schema namespace. It is
/// part of the keychain item identity, which keeps the vault from updating or
/// deleting another password manager's item for the same host/account tuple.
///
/// These are traditional login-keychain items deliberately. Data-protection
/// keychain access-control items are stronger on properly provisioned builds,
/// but they fail with -34018 in mybro's current local-signing context; M1/M2
/// must not pretend that an app-level prompt is a cryptographic vault lock.
const KEYCHAIN_SECURITY_DOMAIN: &str = "mybro-password-vault-v1";
const KEYCHAIN_LABEL: &str = "MyBro password vault v1";
const KEYCHAIN_PATH: &str = "/";
const NEVER_SAVE_DIR: &str = "password-vault";
const NEVER_SAVE_FILE: &str = "never-save.json";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) enum VaultScheme {
    Http,
    Https,
}

impl VaultScheme {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Https => "https",
        }
    }

    const fn default_port(self) -> u16 {
        match self {
            Self::Http => 80,
            Self::Https => 443,
        }
    }

    fn keychain_protocol(self) -> CFString {
        match self {
            Self::Http => SecConstant::AttrProtocolHttp.cf_string(),
            Self::Https => SecConstant::AttrProtocolHttps.cf_string(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct VaultOrigin {
    scheme: VaultScheme,
    /// Canonical host text as it appears in an origin. IPv6 keeps brackets.
    host: String,
    /// Effective port, including an implicit default port.
    port: u16,
    canonical: String,
}

impl VaultOrigin {
    pub(crate) fn canonical(&self) -> &str {
        &self.canonical
    }

    pub(crate) const fn scheme(&self) -> VaultScheme {
        self.scheme
    }

    /// The server attribute used in keychain items. Keychain internet-password
    /// server values are host text rather than origin syntax, so IPv6 brackets
    /// are URL syntax and are not part of the stored server name.
    fn keychain_server(&self) -> &str {
        self.host
            .strip_prefix('[')
            .and_then(|host| host.strip_suffix(']'))
            .unwrap_or(&self.host)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OriginError {
    Invalid,
    UnsupportedScheme,
    InsecureHttp,
}

/// Canonicalizes an absolute URL or origin to exact vault identity:
/// lowercase scheme/host, IDNA through the URL parser, trailing root dots
/// removed, default port implicit in display, and userinfo/path/query/fragment
/// discarded. HTTP is accepted only for loopback development origins.
pub(crate) fn origin_from_url(input: &str) -> Result<VaultOrigin, OriginError> {
    if input.is_empty()
        || input.len() > 2048
        || input.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(OriginError::Invalid);
    }
    let url = Url::parse(input).map_err(|_| OriginError::Invalid)?;
    let scheme = match url.scheme().to_ascii_lowercase().as_str() {
        "https" => VaultScheme::Https,
        "http" => VaultScheme::Http,
        _ => return Err(OriginError::UnsupportedScheme),
    };
    let raw_host = url.host_str().ok_or(OriginError::Invalid)?;
    let host = canonical_host(raw_host).ok_or(OriginError::Invalid)?;
    let port = url.port_or_known_default().ok_or(OriginError::Invalid)?;
    if scheme == VaultScheme::Http && !loopback_host(&host) {
        return Err(OriginError::InsecureHttp);
    }
    let default = port == scheme.default_port();
    let canonical = if default {
        format!("{}://{host}", scheme.as_str())
    } else {
        format!("{}://{host}:{port}", scheme.as_str())
    };
    Ok(VaultOrigin {
        scheme,
        host,
        port,
        canonical,
    })
}

/// Canonicalizes the trusted fields of WebKit's public `WKSecurityOrigin`. The
/// message body is never an input to this identity.
pub(crate) fn origin_from_security_origin(
    protocol: &str,
    host: &str,
    port: isize,
) -> Result<VaultOrigin, OriginError> {
    if protocol.is_empty() || host.is_empty() || host.len() > 512 {
        return Err(OriginError::Invalid);
    }
    let protocol = protocol.to_ascii_lowercase();
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_owned()
    };
    let input = if port > 0 {
        let Ok(port) = u16::try_from(port) else {
            return Err(OriginError::Invalid);
        };
        format!("{protocol}://{host}:{port}")
    } else {
        format!("{protocol}://{host}")
    };
    origin_from_url(&input)
}

fn canonical_host(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > 512 {
        return None;
    }
    if let Some(inner) = raw
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
    {
        let address: std::net::Ipv6Addr = inner.parse().ok()?;
        return Some(format!("[{address}]"));
    }
    // Exactly one root dot is insignificant. Additional trailing dots are
    // malformed empty labels, not more spelling variants of the same host;
    // rejecting them preserves exact matching instead of over-canonicalizing.
    let host = raw.strip_suffix('.').unwrap_or(raw).to_ascii_lowercase();
    if host.is_empty()
        || host.ends_with('.')
        || host.len() > 253
        || host.chars().any(|c| {
            c.is_control() || c.is_whitespace() || matches!(c, '/' | '?' | '#' | '@' | ':')
        })
    {
        return None;
    }
    Some(host)
}

fn loopback_host(host: &str) -> bool {
    let unbracketed = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    if unbracketed == "localhost" || unbracketed.ends_with(".localhost") {
        return true;
    }
    unbracketed
        .parse::<IpAddr>()
        .is_ok_and(|address| address.is_loopback())
}

/// Field shape accepted for a capture. Lengths are Unicode scalar counts, not
/// bytes, matching the user-facing bound rather than a storage encoding detail.
pub(crate) fn valid_capture_fields(username: &str, password: &str) -> bool {
    !password.is_empty()
        && username.chars().count() <= MAX_USERNAME_CHARS
        && password.chars().count() <= MAX_PASSWORD_CHARS
}

/// A small sliding-window admission limiter for forged/malformed vault posts.
pub(crate) struct RateLimiter {
    limit: usize,
    window: Duration,
    recent: VecDeque<Instant>,
}

impl RateLimiter {
    pub(crate) const fn new(limit: usize, window: Duration) -> Self {
        Self {
            limit,
            window,
            recent: VecDeque::new(),
        }
    }

    pub(crate) fn admit_at(&mut self, now: Instant) -> bool {
        while self
            .recent
            .front()
            .is_some_and(|at| now.duration_since(*at) >= self.window)
        {
            self.recent.pop_front();
        }
        if self.recent.len() >= self.limit {
            return false;
        }
        self.recent.push_back(now);
        true
    }
}

pub(crate) fn pending_expired(created: Instant, now: Instant) -> bool {
    now.duration_since(created) >= PENDING_TTL
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct KeychainError {
    pub status: OSStatus,
}

impl KeychainError {
    const fn new(status: OSStatus) -> Self {
        Self { status }
    }
}

pub(crate) type KeychainResult<T> = Result<T, KeychainError>;

const fn check(status: OSStatus) -> KeychainResult<()> {
    if status == errSecSuccess {
        Ok(())
    } else {
        Err(KeychainError::new(status))
    }
}

/// The Security.framework `CFString` constants this module uses as `SecItem`
/// query keys and values. A closed type keeps every unsafe extern-static
/// read behind this one conversion.
#[derive(Clone, Copy)]
enum SecConstant {
    Class,
    ClassInternetPassword,
    AttrServer,
    AttrSecurityDomain,
    AttrAccount,
    AttrPath,
    AttrPort,
    AttrProtocol,
    AttrProtocolHttp,
    AttrProtocolHttps,
    AttrAuthenticationType,
    AttrAuthenticationTypeHtmlForm,
    AttrLabel,
    ReturnAttributes,
    ReturnData,
    MatchLimit,
    MatchLimitAll,
    ValueData,
}

impl SecConstant {
    fn cf_string(self) -> CFString {
        // SAFETY: every variant names a valid immutable static CFString
        // constant exported by Security.framework, including the three
        // public statics missing from security-framework-sys, and get-rule
        // wrapping only borrows that immortal object.
        unsafe {
            CFString::wrap_under_get_rule(match self {
                Self::Class => kSecClass,
                Self::ClassInternetPassword => kSecClassInternetPassword,
                Self::AttrServer => kSecAttrServer,
                Self::AttrSecurityDomain => kSecAttrSecurityDomain,
                Self::AttrAccount => kSecAttrAccount,
                Self::AttrPath => kSecAttrPath,
                Self::AttrPort => kSecAttrPort,
                Self::AttrProtocol => kSecAttrProtocol,
                Self::AttrProtocolHttp => kSecAttrProtocolHTTP,
                Self::AttrProtocolHttps => kSecAttrProtocolHTTPS,
                Self::AttrAuthenticationType => kSecAttrAuthenticationType,
                Self::AttrAuthenticationTypeHtmlForm => kSecAttrAuthenticationTypeHTMLForm,
                Self::AttrLabel => kSecAttrLabel,
                Self::ReturnAttributes => kSecReturnAttributes,
                Self::ReturnData => kSecReturnData,
                Self::MatchLimit => kSecMatchLimit,
                Self::MatchLimitAll => kSecMatchLimitAll,
                Self::ValueData => kSecValueData,
            })
        }
    }
}

type QueryPair = (CFString, CFType);

fn string_value(value: &str) -> CFType {
    CFString::from(value).into_CFType()
}

fn number_value(value: i32) -> CFType {
    CFNumber::from(value).into_CFType()
}

fn bool_value(value: bool) -> CFType {
    CFBoolean::from(value).into_CFType()
}

fn data_value(value: &[u8]) -> CFType {
    CFData::from_buffer(value).into_CFType()
}

fn base_query(origin: &VaultOrigin, username: &str) -> Vec<QueryPair> {
    vec![
        (
            SecConstant::Class.cf_string(),
            SecConstant::ClassInternetPassword.cf_string().into_CFType(),
        ),
        (
            SecConstant::AttrServer.cf_string(),
            string_value(origin.keychain_server()),
        ),
        (
            SecConstant::AttrSecurityDomain.cf_string(),
            string_value(KEYCHAIN_SECURITY_DOMAIN),
        ),
        (SecConstant::AttrAccount.cf_string(), string_value(username)),
        (
            SecConstant::AttrPath.cf_string(),
            string_value(KEYCHAIN_PATH),
        ),
        (
            SecConstant::AttrPort.cf_string(),
            number_value(i32::from(origin.port)),
        ),
        (
            SecConstant::AttrProtocol.cf_string(),
            origin.scheme().keychain_protocol().into_CFType(),
        ),
        (
            SecConstant::AttrAuthenticationType.cf_string(),
            SecConstant::AttrAuthenticationTypeHtmlForm
                .cf_string()
                .into_CFType(),
        ),
    ]
}

fn dictionary(pairs: &[QueryPair]) -> CFDictionary<CFString, CFType> {
    CFDictionary::from_CFType_pairs(pairs)
}

/// The outcome of one synchronous `SecItemCopyMatching` call: the raw status
/// and, when the API returned an object, that create-rule result already
/// owned as a `CFType`.
struct CopyMatchOutcome {
    status: OSStatus,
    result: Option<CFType>,
}

fn copy_matching(query: &CFDictionary<CFString, CFType>) -> CopyMatchOutcome {
    let mut result: CFTypeRef = std::ptr::null();
    // SAFETY: `query` is a live query dictionary for this synchronous call
    // and `result` is a valid out-pointer.
    let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &raw mut result) };
    // SAFETY: a non-null result is a create-rule object owned by this call;
    // it is consumed exactly once into CFType here.
    let result = unsafe { (!result.is_null()).then(|| CFType::wrap_under_create_rule(result)) };
    CopyMatchOutcome { status, result }
}

/// Whether an exact identity exists, using an attributes-only metadata read.
/// No password bytes are requested here.
pub(crate) fn keychain_item_exists(origin: &VaultOrigin, username: &str) -> KeychainResult<bool> {
    let mut pairs = base_query(origin, username);
    pairs.push((SecConstant::ReturnAttributes.cf_string(), bool_value(true)));
    let outcome = copy_matching(&dictionary(&pairs));
    if outcome.status == errSecItemNotFound {
        return Ok(false);
    }
    check(outcome.status)?;
    Ok(true)
}

/// Reads the exact item's password bytes. Callers use this only after the
/// metadata-first existence probe or when a same-password comparison is
/// explicitly required; the bytes are zeroized on drop.
pub(crate) fn keychain_read_password(
    origin: &VaultOrigin,
    username: &str,
) -> KeychainResult<Option<Zeroizing<Vec<u8>>>> {
    if !keychain_item_exists(origin, username)? {
        return Ok(None);
    }
    let mut pairs = base_query(origin, username);
    pairs.push((SecConstant::ReturnData.cf_string(), bool_value(true)));
    let outcome = copy_matching(&dictionary(&pairs));
    if outcome.status == errSecItemNotFound {
        return Ok(None);
    }
    check(outcome.status)?;
    let Some(data) = outcome.result.and_then(CFType::downcast_into::<CFData>) else {
        return Err(KeychainError::new(
            security_framework_sys::base::errSecParam,
        ));
    };
    Ok(Some(Zeroizing::new(data.bytes().to_vec())))
}

/// Creates or updates the one item identified by exact origin+username. The
/// only item value is the password; metadata is namespaced by the vault's
/// security domain and never carries secret material.
pub(crate) fn keychain_write_password(
    origin: &VaultOrigin,
    username: &str,
    password: &[u8],
) -> KeychainResult<()> {
    let query_pairs = base_query(origin, username);
    let mut add_pairs = query_pairs.clone();
    add_pairs.push((
        SecConstant::AttrLabel.cf_string(),
        string_value(KEYCHAIN_LABEL),
    ));
    add_pairs.push((SecConstant::ValueData.cf_string(), data_value(password)));
    let add = dictionary(&add_pairs);
    // SAFETY: `add` is a live CFDictionary for the call, and a null result
    // pointer asks SecItemAdd to return nothing.
    let status = unsafe { SecItemAdd(add.as_concrete_TypeRef(), std::ptr::null_mut()) };
    if status != errSecDuplicateItem {
        return check(status);
    }
    let query = dictionary(&query_pairs);
    let update_pairs = vec![(SecConstant::ValueData.cf_string(), data_value(password))];
    let update = dictionary(&update_pairs);
    // SAFETY: both dictionaries are live for the call.
    check(unsafe { SecItemUpdate(query.as_concrete_TypeRef(), update.as_concrete_TypeRef()) })
}

/// Deletes exactly one vault item. Missing items are a successful no-op so
/// cleanup can be idempotent without first reading secrets.
pub(crate) fn keychain_delete_password(
    origin: &VaultOrigin,
    username: &str,
) -> KeychainResult<bool> {
    let query = dictionary(&base_query(origin, username));
    // SAFETY: `query` is a live CFDictionary for the call.
    let status = unsafe { SecItemDelete(query.as_concrete_TypeRef()) };
    if status == errSecItemNotFound {
        return Ok(false);
    }
    check(status)?;
    Ok(true)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct VaultItemMetadata {
    pub server: String,
    pub security_domain: String,
    pub account: String,
    pub path: String,
    pub port: u16,
    pub protocol: String,
    pub authentication_type: String,
}

impl VaultItemMetadata {
    pub(crate) fn matches_origin(&self, origin: &VaultOrigin) -> bool {
        self.server == origin.keychain_server()
            && self.security_domain == KEYCHAIN_SECURITY_DOMAIN
            && self.path == KEYCHAIN_PATH
            && self.port == origin.port
            && self.protocol == origin.scheme().keychain_protocol()
            && self.authentication_type == SecConstant::AttrAuthenticationTypeHtmlForm.cf_string()
    }
}

fn cf_string_at(raw: CFTypeRef) -> Option<String> {
    // SAFETY: `raw` is not null on this side of the `||`, and callers pass a CF
    // object that the collection or result it came from keeps alive.
    if raw.is_null() || unsafe { CFGetTypeID(raw) } != CFString::type_id() {
        return None;
    }
    // SAFETY: `raw` was just checked to be a CFString, and the get rule fits:
    // the collection keeps its reference and the wrapper retains its own.
    let value = unsafe { CFString::wrap_under_get_rule(raw as CFStringRef) };
    Some(value.to_string())
}

fn cf_number_at(raw: CFTypeRef) -> Option<i32> {
    // SAFETY: `raw` is not null on this side of the `||`, and callers pass a CF
    // object that the collection or result it came from keeps alive.
    if raw.is_null() || unsafe { CFGetTypeID(raw) } != CFNumber::type_id() {
        return None;
    }
    // SAFETY: `raw` was just checked to be a CFNumber, and the get rule fits:
    // the collection keeps its reference and the wrapper retains its own.
    let value =
        unsafe { CFNumber::wrap_under_get_rule(raw as core_foundation_sys::number::CFNumberRef) };
    value.to_i32()
}

fn parse_attribute_dict(raw: CFTypeRef) -> Option<VaultItemMetadata> {
    if raw.is_null()
        // SAFETY: `raw` is not null on this side of the `||`, and callers pass
        // a CF object that the collection or result it came from keeps alive.
        || unsafe { CFGetTypeID(raw) }
            != CFDictionary::<*const core::ffi::c_void, *const core::ffi::c_void>::type_id()
    {
        return None;
    }
    // SAFETY: `raw` was just checked to be a CFDictionary, and the get rule
    // fits: the caller keeps its reference and the wrapper retains its own.
    let dict: CFDictionary = unsafe { CFDictionary::wrap_under_get_rule(raw as CFDictionaryRef) };
    let (keys, values) = dict.get_keys_and_values();
    let mut server = None;
    let mut security_domain = None;
    let mut account = None;
    let mut path = None;
    let mut port = None;
    let mut protocol = None;
    let mut authentication_type = None;
    for (key, value) in keys.iter().zip(values.iter()) {
        let key = cf_string_at(*key)?;
        match key.as_str() {
            "srvr" => server = cf_string_at(*value),
            "sdmn" => security_domain = cf_string_at(*value),
            "acct" => account = cf_string_at(*value),
            "path" => path = cf_string_at(*value),
            "port" => port = cf_number_at(*value).and_then(|value| u16::try_from(value).ok()),
            "ptcl" => protocol = cf_string_at(*value),
            "atyp" => authentication_type = cf_string_at(*value),
            _ => {}
        }
    }
    Some(VaultItemMetadata {
        server: server?,
        security_domain: security_domain.unwrap_or_default(),
        account: account?,
        path: path?,
        port: port?,
        protocol: protocol?,
        authentication_type: authentication_type?,
    })
}

/// Attributes-only scan of mybro's internet-password namespace. It never
/// requests item data; metadata is used for counts and exact cleanup only.
pub(crate) fn keychain_scan_metadata() -> KeychainResult<Vec<VaultItemMetadata>> {
    let pairs = vec![
        (
            SecConstant::Class.cf_string(),
            SecConstant::ClassInternetPassword.cf_string().into_CFType(),
        ),
        (
            SecConstant::AttrSecurityDomain.cf_string(),
            string_value(KEYCHAIN_SECURITY_DOMAIN),
        ),
        (SecConstant::ReturnAttributes.cf_string(), bool_value(true)),
        (
            SecConstant::MatchLimit.cf_string(),
            SecConstant::MatchLimitAll.cf_string().into_CFType(),
        ),
    ];
    let outcome = copy_matching(&dictionary(&pairs));
    if outcome.status == errSecItemNotFound {
        return Ok(Vec::new());
    }
    check(outcome.status)?;
    let Some(result) = outcome.result else {
        return Ok(Vec::new());
    };
    let mut items = Vec::new();
    if let Some(array) = result.downcast::<CFArray>() {
        for value in array.get_all_values() {
            if let Some(metadata) = parse_attribute_dict(value) {
                items.push(metadata);
            }
        }
    } else if let Some(metadata) = parse_attribute_dict(result.as_concrete_TypeRef()) {
        items.push(metadata);
    }
    Ok(items)
}

pub(crate) fn keychain_count_for_origin(origin: &VaultOrigin) -> KeychainResult<usize> {
    Ok(keychain_scan_metadata()?
        .iter()
        .filter(|item| item.matches_origin(origin))
        .count())
}

pub(crate) fn keychain_accounts_for_origin(origin: &VaultOrigin) -> KeychainResult<Vec<String>> {
    let mut accounts: Vec<String> = keychain_scan_metadata()?
        .into_iter()
        .filter(|item| item.matches_origin(origin))
        .map(|item| item.account)
        .collect();
    accounts.sort();
    accounts.dedup();
    Ok(accounts)
}

/// The never-save list is non-secret metadata. It lives in a small
/// native-managed JSON file below NSH's per-app data directory, not in NSH
/// Storage, and contains canonical exact origins only.
pub(crate) struct NeverSaveStore {
    path: Option<PathBuf>,
    origins: HashSet<String>,
}

impl NeverSaveStore {
    pub(crate) fn load(path: Option<PathBuf>) -> Self {
        let mut origins = HashSet::new();
        if let Some(path) = &path
            && let Ok(bytes) = fs::read(path)
            && let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes)
            && let Some(entries) = value
                .get("neverSave")
                .and_then(|entries| entries.as_array())
        {
            for entry in entries.iter().filter_map(|entry| entry.as_str()) {
                if let Ok(origin) = origin_from_url(entry) {
                    origins.insert(origin.canonical().to_owned());
                }
            }
        }
        Self { path, origins }
    }

    pub(crate) fn contains(&self, origin: &VaultOrigin) -> bool {
        self.origins.contains(origin.canonical())
    }

    pub(crate) fn insert(&mut self, origin: &VaultOrigin) -> Result<bool, String> {
        let inserted = self.origins.insert(origin.canonical().to_owned());
        if inserted {
            self.persist()?;
        }
        Ok(inserted)
    }

    pub(crate) fn remove(&mut self, origin: &VaultOrigin) -> Result<bool, String> {
        let removed = self.origins.remove(origin.canonical());
        if removed {
            self.persist()?;
        }
        Ok(removed)
    }

    fn persist(&self) -> Result<(), String> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let mut origins: Vec<&String> = self.origins.iter().collect();
        origins.sort();
        let bytes = serde_json::to_vec_pretty(&json!({
            "version": 1,
            "neverSave": origins,
        }))
        .map_err(|error| format!("encode never-save metadata: {error}"))?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("create vault metadata directory: {error}"))?;
        }
        let temporary = path.with_file_name(format!(
            ".{}.tmp-{}",
            path.file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("never-save.json"),
            std::process::id()
        ));
        {
            let mut file = fs::OpenOptions::new()
                .create(true)
                .truncate(true)
                .write(true)
                .open(&temporary)
                .map_err(|error| format!("open never-save temporary file: {error}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
            }
            file.write_all(&bytes)
                .map_err(|error| format!("write never-save metadata: {error}"))?;
            file.sync_all()
                .map_err(|error| format!("sync never-save metadata: {error}"))?
        };
        fs::rename(&temporary, path)
            .map_err(|error| format!("replace never-save metadata: {error}"))?;
        Ok(())
    }
}

fn default_never_save_path() -> Option<PathBuf> {
    nsh_core::data_dir().map(|dir| dir.join(NEVER_SAVE_DIR).join(NEVER_SAVE_FILE))
}

static SHARED_NEVER_SAVE: OnceLock<Mutex<NeverSaveStore>> = OnceLock::new();

pub(crate) fn shared_never_save() -> &'static Mutex<NeverSaveStore> {
    SHARED_NEVER_SAVE.get_or_init(|| Mutex::new(NeverSaveStore::load(default_never_save_path())))
}

#[cfg(test)]
mod tests {
    use super::{
        KEYCHAIN_SECURITY_DOMAIN, MAX_PASSWORD_CHARS, MAX_USERNAME_CHARS, NeverSaveStore,
        PENDING_TTL, RateLimiter, origin_from_security_origin, origin_from_url, pending_expired,
        valid_capture_fields,
    };
    use std::{
        fs,
        time::{Duration, Instant},
    };

    fn canonical(input: &str) -> String {
        origin_from_url(input).expect(input).canonical().to_owned()
    }

    #[test]
    fn canonicalization_discards_everything_but_exact_origin() {
        assert_eq!(
            canonical("HTTPS://EXAMPLE.COM:443/user?x#y"),
            "https://example.com"
        );
        assert_eq!(
            canonical("https://user:pass@EXAMPLE.COM./login"),
            "https://example.com"
        );
        assert_eq!(
            canonical("https://example.com:444/"),
            "https://example.com:444"
        );
        assert_eq!(canonical("http://127.0.0.1:80/login"), "http://127.0.0.1");
        assert_eq!(
            canonical("http://localhost.:18080/login"),
            "http://localhost:18080"
        );
        assert_eq!(canonical("https://[0:0:0:0:0:0:0:1]:443/"), "https://[::1]");
    }

    #[test]
    fn canonicalization_uses_idna_and_exact_host_matching() {
        assert_eq!(
            canonical("https://bücher.example/"),
            "https://xn--bcher-kva.example"
        );
        origin_from_url("https://sub.example.com/").unwrap();
        assert_ne!(
            canonical("https://sub.example.com/"),
            canonical("https://example.com/")
        );
        origin_from_url("file:///tmp/login").unwrap_err();
        origin_from_url("ftp://example.com/").unwrap_err();
        origin_from_url("https://example.com../").unwrap_err();
    }

    #[test]
    fn http_is_loopback_only() {
        origin_from_url("http://example.com/").unwrap_err();
        origin_from_url("http://localhost/").unwrap();
        origin_from_url("http://test.localhost:18080/").unwrap();
        origin_from_url("http://127.0.0.1/").unwrap();
        origin_from_url("http://[::1]/").unwrap();
        assert_eq!(canonical("http://2130706433/"), "http://127.0.0.1");
        origin_from_url("http://10.0.0.8/").unwrap_err();
    }

    #[test]
    fn security_origin_fields_are_the_only_origin_input_shape() {
        let origin = origin_from_security_origin("HTTPS", "EXAMPLE.COM.", 443).expect("origin");
        assert_eq!(origin.canonical(), "https://example.com");
        let ipv6 = origin_from_security_origin("https", "::1", 8443).expect("ipv6");
        assert_eq!(ipv6.canonical(), "https://[::1]:8443");
        origin_from_security_origin("http", "example.com", 80).unwrap_err();
        origin_from_security_origin("https", "", 443).unwrap_err();
        origin_from_security_origin("https", "example.com", 70000).unwrap_err();
    }

    #[test]
    fn capture_field_bounds_are_unicode_scalar_counts() {
        assert!(valid_capture_fields("", "x"));
        assert!(!valid_capture_fields("", ""));
        assert!(valid_capture_fields(&"u".repeat(MAX_USERNAME_CHARS), "x"));
        assert!(!valid_capture_fields(
            &"u".repeat(MAX_USERNAME_CHARS + 1),
            "x"
        ));
        assert!(valid_capture_fields("u", &"p".repeat(MAX_PASSWORD_CHARS)));
        assert!(!valid_capture_fields(
            "u",
            &"p".repeat(MAX_PASSWORD_CHARS + 1)
        ));
        assert!(valid_capture_fields("雪".repeat(8).as_str(), "password"));
    }

    #[test]
    fn vault_rate_limiter_uses_a_sliding_window() {
        let start = Instant::now();
        let mut limiter = RateLimiter::new(2, Duration::from_secs(10));
        assert!(limiter.admit_at(start));
        assert!(limiter.admit_at(start + Duration::from_secs(1)));
        assert!(!limiter.admit_at(start + Duration::from_secs(2)));
        assert!(limiter.admit_at(start + Duration::from_secs(10)));
    }

    #[test]
    fn pending_credentials_expire_at_their_ttl() {
        let start = Instant::now();
        assert!(!pending_expired(
            start,
            (start + PENDING_TTL)
                .checked_sub(Duration::from_millis(1))
                .unwrap()
        ));
        assert!(pending_expired(start, start + PENDING_TTL));
    }

    #[test]
    fn never_save_round_trips_canonical_origins_without_secrets() {
        let root = std::env::temp_dir().join(format!(
            "mybro-vault-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("time")
                .as_nanos()
        ));
        let path = root.join("password-vault").join("never-save.json");
        let origin = origin_from_url("https://EXAMPLE.com./login").expect("origin");
        let mut store = NeverSaveStore::load(Some(path.clone()));
        assert!(!store.contains(&origin));
        store.insert(&origin).expect("insert");
        let bytes = fs::read(&path).expect("never-save file");
        let text = String::from_utf8(bytes).expect("utf8");
        assert!(text.contains("https://example.com"));
        assert!(!text.contains("password"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(
                fs::metadata(&path).expect("metadata").permissions().mode() & 0o777,
                0o600
            )
        };
        let mut loaded = NeverSaveStore::load(Some(path.clone()));
        assert!(loaded.contains(&origin));
        assert!(loaded.remove(&origin).expect("remove"));
        assert!(!NeverSaveStore::load(Some(path)).contains(&origin));
        let _ = fs::remove_file(root.join("password-vault").join("never-save.json"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn keychain_namespace_is_versioned_and_not_the_placeholder_app_id() {
        assert_eq!(KEYCHAIN_SECURITY_DOMAIN, "mybro-password-vault-v1");
        assert!(!KEYCHAIN_SECURITY_DOMAIN.contains("com.example"));
    }

    /// Manual local probe for the real login keychain. It is ignored in the
    /// normal suite because keychain availability depends on the host's code
    /// signing context; the fixture is an obviously fake reserved-name origin
    /// and is deleted before and after the roundtrip, including panic paths.
    #[test]
    #[ignore = "needs the host's real login keychain"]
    fn keychain_fixture_roundtrip() {
        use super::{
            VaultOrigin, keychain_count_for_origin, keychain_delete_password,
            keychain_read_password, keychain_write_password,
        };
        struct Cleanup {
            origin: VaultOrigin,
            username: &'static str,
        }
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = keychain_delete_password(&self.origin, self.username);
            }
        }

        let origin = origin_from_url("https://mybro-fixture.invalid/").expect("origin");
        let username = "mybro-fixture-user-do-not-use";
        let fixture = b"mybro-fixture-secret-do-not-use";
        let _ = keychain_delete_password(&origin, username);
        let _cleanup = Cleanup {
            origin: origin.clone(),
            username,
        };
        keychain_write_password(&origin, username, fixture).expect("write fixture");
        let stored = keychain_read_password(&origin, username)
            .expect("read fixture")
            .expect("fixture present");
        assert!(
            stored.as_slice() == fixture,
            "fixture roundtrip returned different bytes"
        );
        assert_eq!(keychain_count_for_origin(&origin).expect("count"), 1);
        assert!(keychain_delete_password(&origin, username).expect("delete fixture"));
        assert!(!keychain_delete_password(&origin, username).expect("delete missing"));

        // Usernameless password-only forms are a valid (if uncommon) identity
        // rather than a reason to invent sentinel metadata. Prove the public
        // keychain schema accepts and cleans up the empty account string too.
        let empty = "";
        let _ = keychain_delete_password(&origin, empty);
        keychain_write_password(&origin, empty, fixture).expect("write empty-account fixture");
        let stored_empty = keychain_read_password(&origin, empty)
            .expect("read empty-account fixture")
            .expect("empty-account fixture present");
        assert!(stored_empty.as_slice() == fixture);
        assert!(keychain_delete_password(&origin, empty).expect("delete empty-account fixture"));
    }
}
