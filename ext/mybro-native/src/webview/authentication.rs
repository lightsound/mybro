//! Checked wrappers over the authentication-challenge forwarding boundary.
//!
//! WebKit hands `webView:didReceiveAuthenticationChallenge:` a forwarding
//! `WKNSURLAuthenticationChallenge`: its documented Foundation methods work
//! through message forwarding, but its runtime class does not implement them
//! directly, which makes objc2's debug verification report a false "method
//! not found" before the runtime can forward. The objects therefore cannot
//! be `extern_class!` mirrors — no downcast checking is possible — so these
//! newtypes fix each documented selector + signature pairing once, over the
//! raw forwarding primitives in `webkit_runtime`.

use std::ffi::c_void;

use objc2::{
    rc::Retained,
    runtime::{AnyObject, Sel},
    sel,
};
use objc2_foundation::NSString;

use super::webkit_runtime::{class, forwarded_class_object, forwarded_isize, forwarded_object};

/// The authentication challenge WebKit passes to the delegate. Soundness is
/// WebKit's delegate contract: the object is a live forwarding challenge for
/// the callback's duration.
pub(super) struct AuthenticationChallenge<'a> {
    object: &'a AnyObject,
}

impl<'a> AuthenticationChallenge<'a> {
    /// Wraps the challenge object WebKit handed the delegate.
    pub(super) const fn new(object: &'a AnyObject) -> Self {
        Self { object }
    }

    /// The documented `protectionSpace` property, `None` on nil.
    pub(super) fn protection_space(&self) -> Option<ProtectionSpace> {
        // SAFETY: `protectionSpace` is NSURLAuthenticationChallenge's
        // documented no-argument object-returning selector, sent through the
        // raw runtime because this forwarding object's class does not
        // implement the method directly (see module docs).
        let space = unsafe { forwarded_object(self.object, sel!(protectionSpace)) };
        // SAFETY: the delegate contract lends a live object or nil, so the
        // retain claims a strong reference on it.
        unsafe { Retained::retain(space) }.map(ProtectionSpace)
    }
}

/// The retained protection space inside a challenge.
pub(super) struct ProtectionSpace(Retained<AnyObject>);

impl ProtectionSpace {
    /// The retained answer to a selector that returns an `NSString` or nil.
    ///
    /// # Safety
    ///
    /// `selector` must be a no-argument selector of `NSURLProtectionSpace`
    /// that returns an `NSString` or nil.
    unsafe fn string(&self, selector: Sel) -> Option<Retained<NSString>> {
        // SAFETY: the caller's guarantee, sent through the same forwarding
        // object as the challenge's own messages.
        let raw = unsafe { forwarded_object(&self.0, selector) };
        // SAFETY: the selector returns a live NSString or nil, retained here
        // before return.
        unsafe { Retained::retain(raw.cast::<NSString>()) }
    }

    /// The documented `authenticationMethod` property.
    pub(super) fn authentication_method(&self) -> Option<Retained<NSString>> {
        // SAFETY: `authenticationMethod` is NSURLProtectionSpace's documented
        // no-argument NSString-returning selector.
        unsafe { self.string(sel!(authenticationMethod)) }
    }

    /// The documented `host` property.
    pub(super) fn host(&self) -> Option<Retained<NSString>> {
        // SAFETY: `host` is NSURLProtectionSpace's documented no-argument
        // NSString-returning selector.
        unsafe { self.string(sel!(host)) }
    }

    /// The documented `port` property.
    pub(super) fn port(&self) -> isize {
        // SAFETY: `port` is NSURLProtectionSpace's documented no-argument
        // NSInteger-returning selector through the same forwarding object.
        unsafe { forwarded_isize(&self.0, sel!(port)) }
    }

    /// A server-trust credential for this protection space, or `None` when
    /// the trust or the `NSURLCredential` class is missing.
    ///
    /// The trust itself is never retained or exposed: it is owned by the
    /// protection space, which is retained here for the duration, and the
    /// documented `+credentialForTrust:` creation happens synchronously.
    pub(super) fn credential(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `serverTrust` is NSURLProtectionSpace's documented
        // no-argument selector returning a SecTrustRef (a CFType pointer)
        // through the same forwarding object.
        let trust = unsafe { forwarded_object(&self.0, sel!(serverTrust)).cast::<c_void>() };
        if trust.is_null() {
            return None;
        }
        let cls = class(c"NSURLCredential")?;
        // SAFETY: `+credentialForTrust:` is NSURLCredential's documented
        // class selector taking a SecTrustRef and returning a credential or
        // nil. The trust stays borrowed: it is owned by the retained
        // protection space and this call is synchronous.
        let credential = unsafe { forwarded_class_object(cls, sel!(credentialForTrust:), trust) };
        // SAFETY: the selector returns a live credential or nil, retained
        // here before return.
        unsafe { Retained::retain(credential) }
    }
}
