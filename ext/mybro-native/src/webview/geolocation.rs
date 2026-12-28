//! CoreLocation backing for the page-side `navigator.geolocation` shim.
//!
//! On WebKit versions without a native geolocation provider, the page-side
//! shim posts `mybro:geolocation:*` messages and this module answers them
//! with public `CLLocationManager` API. macOS 27 WebKit can instead ask for
//! permission itself; both paths share this module's session-only origin
//! consent. All objects and callbacks in this module are main-thread only.

use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    ffi::CStr,
    rc::{Rc, Weak},
    time::{SystemTime, UNIX_EPOCH},
};

use nsh_core::JsonValue;
use nsh_platform_macos::ComponentContext;
use objc2::{
    DefinedClass as _, Encode, Encoding, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSArray, NSBundle, NSDate, NSError, NSObject, NSObjectProtocol, NSString};
use serde_json::json;

use super::permissions::{PermissionKind, SitePermissions};
use super::webkit_types::{
    Location, LocationManager, WKFrameInfoExt as _, WKScriptMessage, WKScriptMessageExt as _,
    WKSecurityOrigin, WKSecurityOriginExt,
};
use super::{class, dialogs, evaluate_javascript};

/// The caps applied to untrusted page options. They are deliberately generous:
/// normal web uses are seconds to minutes, while unbounded values must not
/// keep native timers or stale-cache acceptance alive forever.
const MAX_TIMEOUT_MS: f64 = 60_000.0;
const MAXIMUM_AGE_CAP_MS: f64 = 3_600_000.0;
/// A fix this recent is the fix CoreLocation just acquired rather than a
/// cached position, even when the web maximumAge is its default zero.
const CURRENT_FIX_GRACE_MS: f64 = 1_000.0;

const PERMISSION_DENIED: u32 = 1;
const POSITION_UNAVAILABLE: u32 = 2;
const TIMEOUT: u32 = 3;

static CORELOCATION_PATH: &CStr = c"/System/Library/Frameworks/CoreLocation.framework/CoreLocation";

fn corelocation() -> bool {
    // SAFETY: loads the public system framework; the handle is never closed.
    !unsafe { libc::dlopen(CORELOCATION_PATH.as_ptr(), libc::RTLD_LAZY) }.is_null()
}

/// Reads one exported `CLLocationAccuracy` constant from CoreLocation. These
/// are public documented constants; dynamic lookup keeps the framework a
/// first-use dependency of the webview rather than of the process.
fn accuracy_constant(name: &CStr) -> Option<f64> {
    if !corelocation() {
        return None;
    }
    // SAFETY: the path is a NUL-terminated constant. The framework is loaded
    // above, so this only takes another handle to it, never unloaded.
    let handle = unsafe { libc::dlopen(CORELOCATION_PATH.as_ptr(), libc::RTLD_LAZY) };
    if handle.is_null() {
        return None;
    }
    // SAFETY: `handle` is the live handle from above and `name` a
    // NUL-terminated symbol name.
    let symbol = unsafe { libc::dlsym(handle, name.as_ptr()) };
    // SAFETY: a non-null symbol is the address of one of the framework's
    // public constant doubles, mapped for the life of the process.
    (!symbol.is_null()).then(|| unsafe { *(symbol as *const f64) })
}

fn desired_accuracy(high_accuracy: bool) -> f64 {
    let name = if high_accuracy {
        c"kCLLocationAccuracyBest"
    } else {
        c"kCLLocationAccuracyHundredMeters"
    };
    accuracy_constant(name).unwrap_or(if high_accuracy { -2.0 } else { 100.0 })
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Coordinate {
    latitude: f64,
    longitude: f64,
}

// SAFETY: the layout and encoding of CoreLocation's documented
// CLLocationCoordinate2D (measured `{CLLocationCoordinate2D=dd}` on macOS
// 27.2.1 / WebKit 22625.2.8.11.9).
unsafe impl Encode for Coordinate {
    const ENCODING: Encoding =
        Encoding::Struct("CLLocationCoordinate2D", &[f64::ENCODING, f64::ENCODING]);
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct GeoOptions {
    enable_high_accuracy: bool,
    timeout_ms: Option<f64>,
    maximum_age_ms: f64,
}

fn nonnegative_ms(value: Option<&JsonValue>, cap: f64) -> Option<f64> {
    value
        .and_then(JsonValue::as_f64)
        .filter(|value| value.is_finite())
        .map(|value| value.max(0.0).min(cap))
}

/// Validates and clamps the untrusted page options. Unknown fields are not
/// represented here and therefore cannot reach CoreLocation.
fn parse_options(value: Option<&JsonValue>) -> GeoOptions {
    let Some(object) = value.and_then(|value| value.as_object()) else {
        return GeoOptions::default();
    };
    GeoOptions {
        enable_high_accuracy: object
            .get("enableHighAccuracy")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
        timeout_ms: nonnegative_ms(object.get("timeout"), MAX_TIMEOUT_MS),
        maximum_age_ms: nonnegative_ms(object.get("maximumAge"), MAXIMUM_AGE_CAP_MS).unwrap_or(0.0),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    SiteGate,
    SystemGate,
    Active,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ServiceMode {
    Idle,
    Single(u32),
    Continuous,
}

struct GeoRequest {
    watch: bool,
    options: GeoOptions,
    stage: Stage,
    order: u64,
    timeout_generation: u64,
    answered_once: bool,
}

/// One consumer of a per-origin consent answer: either a shim request that
/// continues into the system/CoreLocation gate, or WebKit's own macOS 27
/// geolocation permission callback.
enum SiteWaiter {
    Request(u32),
    Permission(Box<dyn Fn(bool)>),
}

struct GeoInner {
    web: RefCell<Option<objc2::rc::Weak<AnyObject>>>,
    manager: RefCell<Option<Retained<LocationManager>>>,
    delegate: RefCell<Option<Retained<MyBroLocationDelegate>>>,
    requests: RefCell<HashMap<u32, GeoRequest>>,
    site_prompting: RefCell<HashSet<String>>,
    site_waiting: RefCell<HashMap<String, Vec<SiteWaiter>>>,
    authorization_requested: Cell<bool>,
    mode: Cell<ServiceMode>,
    suppressed_single_error: Cell<Option<u32>>,
    sequence: Cell<u64>,
    shutdown: Cell<bool>,
    site_permissions: SitePermissions,
    cx: ComponentContext,
    /// Taken where the component was built: the proof this state lives on
    /// the main thread.
    mtm: MainThreadMarker,
}

impl GeoInner {
    fn next_sequence(&self) -> u64 {
        let next = self.sequence.get() + 1;
        self.sequence.set(next);
        next
    }
}

struct MyBroLocationDelegateIvars {
    inner: Weak<GeoInner>,
}

define_class!(
    /// `CLLocationManagerDelegate` implementation. The selectors are the
    /// documented public methods in CoreLocation's CLLocationManagerDelegate.h:
    /// `locationManager:didUpdateLocations:` (macOS 10.9), `didFailWithError`,
    /// and `locationManagerDidChangeAuthorization:` (macOS 11).
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = MyBroLocationDelegateIvars]
    #[name = "MyBroLocationDelegate"]
    struct MyBroLocationDelegate;

    unsafe impl NSObjectProtocol for MyBroLocationDelegate {}

    impl MyBroLocationDelegate {
        #[unsafe(method(locationManager:didUpdateLocations:))]
        fn did_update_locations(&self, _manager: &LocationManager, locations: &NSArray<Location>) {
            if let Some(inner) = self.ivars().inner.upgrade() {
                did_update_locations(&inner, locations);
            }
        }

        #[unsafe(method(locationManager:didFailWithError:))]
        fn did_fail_with_error(&self, _manager: &LocationManager, error: &NSError) {
            if let Some(inner) = self.ivars().inner.upgrade() {
                did_fail_with_error(&inner, error);
            }
        }

        #[unsafe(method(locationManagerDidChangeAuthorization:))]
        fn did_change_authorization(&self, manager: &LocationManager) {
            if let Some(inner) = self.ivars().inner.upgrade() {
                did_change_authorization(&inner, manager);
            }
        }
    }
);

impl MyBroLocationDelegate {
    fn new(mtm: MainThreadMarker, inner: &Rc<GeoInner>) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(MyBroLocationDelegateIvars {
            inner: Rc::downgrade(inner),
        });
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }
}

/// Typed CoreLocation sends. CoreLocation is lazily dlopen'd: every class
/// lookup below runs only after `corelocation()` has loaded the framework,
/// so these methods can never make the framework an eager dependency.
impl LocationManager {
    /// A new manager, or `None` while CoreLocation is not available.
    fn new() -> Option<Retained<Self>> {
        if !corelocation() {
            return None;
        }
        // SAFETY: CoreLocation is loaded above, so the class lookup is valid;
        // `new` is CLLocationManager's documented creation API.
        unsafe { msg_send![class(c"CLLocationManager")?, new] }
    }

    /// Whether the system's location services are enabled at all.
    fn location_services_enabled() -> bool {
        if !corelocation() {
            return false;
        }
        let Some(cls) = class(c"CLLocationManager") else {
            return false;
        };
        // SAFETY: documented CLLocationManager class property.
        unsafe {
            let enabled: Bool = msg_send![cls, locationServicesEnabled];
            enabled.as_bool()
        }
    }

    /// The documented `delegate` setter; `None` detaches the delegate.
    fn set_delegate(&self, delegate: Option<&MyBroLocationDelegate>) {
        let _: () = {
            match delegate {
                // SAFETY: `self` is a checked CLLocationManager, `setDelegate:` is
                // its documented delegate property, and the argument is this
                // service's live main-thread delegate object or nil.
                Some(delegate) => unsafe { msg_send![self, setDelegate: delegate] },
                // SAFETY: as above, with nil to clear the delegate.
                None => unsafe { msg_send![self, setDelegate: std::ptr::null::<AnyObject>()] },
            }
        };
    }

    /// The documented `startUpdatingLocation` command.
    fn start_updating(&self) {
        // SAFETY: `self` is a checked CLLocationManager and
        // `startUpdatingLocation` is its documented API.
        let _: () = unsafe { msg_send![self, startUpdatingLocation] };
    }

    /// The documented `stopUpdatingLocation` command; also the documented
    /// cancellation of an outstanding `requestLocation`.
    fn stop_updating(&self) {
        // SAFETY: `self` is a checked CLLocationManager and
        // `stopUpdatingLocation` is its documented API.
        let _: () = unsafe { msg_send![self, stopUpdatingLocation] };
    }

    /// The documented `requestLocation` command (macOS 10.14), used only
    /// while no continuous watch is active because CoreLocation documents
    /// them as mutually exclusive.
    fn request_location(&self) {
        // SAFETY: `self` is a checked CLLocationManager and `requestLocation`
        // is its documented API.
        let _: () = unsafe { msg_send![self, requestLocation] };
    }

    /// The documented `requestWhenInUseAuthorization` command (macOS 10.15).
    /// It is a no-op without the Info.plist usage key; that case is rejected
    /// before this point.
    fn request_when_in_use_authorization(&self) {
        // SAFETY: `self` is a checked CLLocationManager and
        // `requestWhenInUseAuthorization` is its documented API.
        let _: () = unsafe { msg_send![self, requestWhenInUseAuthorization] };
    }

    /// The documented `desiredAccuracy` property.
    fn set_desired_accuracy(&self, accuracy: f64) {
        // SAFETY: `self` is a checked CLLocationManager and `desiredAccuracy`
        // is its documented property taking a CLLocationAccuracy double.
        let _: () = unsafe { msg_send![self, setDesiredAccuracy: accuracy] };
    }

    /// The documented macOS 11 `authorizationStatus` property.
    fn authorization_status(&self) -> i32 {
        // SAFETY: `self` is a checked CLLocationManager and
        // `authorizationStatus` is its documented CLAuthorizationStatus
        // (signed int) property.
        unsafe { msg_send![self, authorizationStatus] }
    }
}

impl Location {
    /// The documented `coordinate` property: two WGS-84 doubles.
    fn coordinate(&self) -> Coordinate {
        // SAFETY: `self` is a checked CLLocation and `coordinate` is its
        // documented CLLocationCoordinate2D property.
        unsafe { msg_send![self, coordinate] }
    }

    /// The documented `horizontalAccuracy` property.
    fn horizontal_accuracy(&self) -> f64 {
        // SAFETY: `self` is a checked CLLocation and `horizontalAccuracy` is
        // its documented property.
        unsafe { msg_send![self, horizontalAccuracy] }
    }

    /// The documented `altitude` property.
    fn altitude(&self) -> f64 {
        // SAFETY: `self` is a checked CLLocation and `altitude` is its
        // documented property.
        unsafe { msg_send![self, altitude] }
    }

    /// The documented `verticalAccuracy` property.
    fn vertical_accuracy(&self) -> f64 {
        // SAFETY: `self` is a checked CLLocation and `verticalAccuracy` is
        // its documented property.
        unsafe { msg_send![self, verticalAccuracy] }
    }

    /// The documented `course` property.
    fn course(&self) -> f64 {
        // SAFETY: `self` is a checked CLLocation and `course` is its
        // documented property.
        unsafe { msg_send![self, course] }
    }

    /// The documented `speed` property.
    fn speed(&self) -> f64 {
        // SAFETY: `self` is a checked CLLocation and `speed` is its
        // documented property.
        unsafe { msg_send![self, speed] }
    }

    /// The documented `timestamp` property, read defensively as nullable.
    fn timestamp(&self) -> Option<Retained<NSDate>> {
        // SAFETY: `self` is a checked CLLocation and `timestamp` is its
        // documented NSDate property.
        unsafe { msg_send![self, timestamp] }
    }
}

/// One component instance's geolocation service. Cloning the handle is cheap;
/// the object graph itself is the shared main-thread `GeoInner`.
#[derive(Clone)]
pub(super) struct Geolocation {
    inner: Rc<GeoInner>,
}

impl Geolocation {
    pub(super) fn new(
        site_permissions: SitePermissions,
        cx: ComponentContext,
        mtm: MainThreadMarker,
    ) -> Self {
        Self {
            inner: Rc::new(GeoInner {
                web: RefCell::new(None),
                manager: RefCell::new(None),
                delegate: RefCell::new(None),
                requests: RefCell::new(HashMap::new()),
                site_prompting: RefCell::new(HashSet::new()),
                site_waiting: RefCell::new(HashMap::new()),
                authorization_requested: Cell::new(false),
                mode: Cell::new(ServiceMode::Idle),
                suppressed_single_error: Cell::new(None),
                sequence: Cell::new(0),
                shutdown: Cell::new(false),
                site_permissions,
                cx,
                mtm,
            }),
        }
    }

    /// Handles one script message body. Returns whether it belonged to the
    /// geolocation namespace, including malformed geolocation payloads (which
    /// are deliberately not forwarded to the browser shell).
    pub(super) fn handle_script_message(
        &self,
        web: &AnyObject,
        message: &WKScriptMessage,
        data: &str,
    ) -> bool {
        let Ok(value) = serde_json::from_str::<JsonValue>(data) else {
            return false;
        };
        let Some(kind) = value.get("type").and_then(|kind| kind.as_str()) else {
            return false;
        };
        if !kind.starts_with("mybro:geolocation:") {
            return false;
        }
        *self.inner.web.borrow_mut() = Some(objc2::rc::Weak::from(web));
        let Some(id) = value
            .get("id")
            .and_then(JsonValue::as_u64)
            .and_then(|id| u32::try_from(id).ok())
            .filter(|id| *id != 0)
        else {
            return true;
        };
        if kind == "mybro:geolocation:clear" {
            self.clear(id);
            return true;
        }
        if !matches!(kind, "mybro:geolocation:get" | "mybro:geolocation:watch") {
            return true;
        }
        if self.inner.requests.borrow().contains_key(&id) {
            log::warn!("mybro/webview: ignored duplicate geolocation request id {id}");
            return true;
        }
        let options = parse_options(value.get("options"));
        let order = self.inner.next_sequence();
        let generation = self.inner.next_sequence();
        self.inner.requests.borrow_mut().insert(
            id,
            GeoRequest {
                watch: kind == "mybro:geolocation:watch",
                options,
                stage: Stage::SiteGate,
                order,
                timeout_generation: generation,
                answered_once: false,
            },
        );
        if let Some(timeout) = options.timeout_ms {
            schedule_timeout(&self.inner, id, timeout, generation);
        }
        let origin = script_message_origin(message);
        self.gate_site(web, origin, id);
        true
    }

    /// A main-frame navigation invalidates every page callback and every id
    /// namespace. The new document starts with no watches, exactly as a real
    /// geolocation implementation would.
    pub(super) fn reset_for_navigation(&self) {
        self.inner.requests.borrow_mut().clear();
        // Navigation invalidates shim request ids, but not a WebKit permission
        // completion already waiting on the same alert: that completion is a
        // borrowed WebKit callback and must still be answered exactly once.
        let mut site_waiting = self.inner.site_waiting.borrow_mut();
        for waiters in site_waiting.values_mut() {
            waiters.retain(|waiter| matches!(waiter, SiteWaiter::Permission(_)));
        }
        site_waiting.retain(|_, waiters| !waiters.is_empty());
        drop(site_waiting);
        self.inner.mode.set(ServiceMode::Idle);
        self.inner.suppressed_single_error.set(None);
        if let Some(manager) = self.inner.manager.borrow().as_ref() {
            manager.stop_updating();
        }
    }

    /// Stops CoreLocation and breaks the delegate edge before teardown.
    pub(super) fn shutdown(&self) {
        self.inner.shutdown.set(true);
        self.reset_for_navigation();
        if let Some(manager) = self.inner.manager.borrow().as_ref() {
            manager.set_delegate(None);
        }
    }

    fn clear(&self, id: u32) {
        let removed = self.inner.requests.borrow_mut().remove(&id).is_some();
        if !removed {
            return;
        }
        self.inner
            .site_waiting
            .borrow_mut()
            .values_mut()
            .for_each(|waiters| {
                waiters.retain(
                    |waiter| !matches!(waiter, SiteWaiter::Request(waiting) if *waiting == id),
                );
            });
        if self.inner.mode.get() == ServiceMode::Single(id) {
            self.inner.mode.set(ServiceMode::Idle);
            // Stopping also cancels an outstanding requestLocation
            // (documented CoreLocation behavior).
            if let Some(manager) = self.inner.manager.borrow().as_ref() {
                manager.stop_updating();
            }
        }
        reconcile_service(&self.inner);
    }

    /// WebKit's macOS 27 geolocation permission delegate uses the same
    /// session-only per-origin consent as the shim. Unlike a shim request, its
    /// answer goes straight back to WebKit; WebKit/CoreLocation then enforce
    /// the system authorization themselves.
    pub(super) fn request_webview_permission(
        &self,
        web: &AnyObject,
        origin: String,
        finish: impl Fn(bool) + 'static,
    ) {
        self.gate_site_waiter(web, origin, SiteWaiter::Permission(Box::new(finish)));
    }

    /// Per-origin session consent runs before any `CLLocationManager` object is
    /// touched. The origin comes from WebKit's script-message frameInfo, never
    /// from the page-controlled JSON body.
    fn gate_site(&self, web: &AnyObject, origin: String, id: u32) {
        self.gate_site_waiter(web, origin, SiteWaiter::Request(id));
    }

    fn gate_site_waiter(&self, web: &AnyObject, origin: String, waiter: SiteWaiter) {
        if let Some(granted) = self
            .inner
            .site_permissions
            .decision(&origin, PermissionKind::Geolocation)
        {
            self.answer_site_waiter(origin, waiter, granted);
            return;
        }
        self.inner
            .site_waiting
            .borrow_mut()
            .entry(origin.clone())
            .or_default()
            .push(waiter);
        if !self
            .inner
            .site_prompting
            .borrow_mut()
            .insert(origin.clone())
        {
            return;
        }
        let inner = Rc::clone(&self.inner);
        let prompt_origin = origin.clone();
        dialogs::geolocation_permission(self.inner.mtm, web, &prompt_origin, move |granted| {
            inner.site_prompting.borrow_mut().remove(&origin);
            inner
                .site_permissions
                .remember_decision(&origin, PermissionKind::Geolocation, granted);
            inner.site_permissions.publish_decision(
                &inner.cx,
                &origin,
                PermissionKind::Geolocation,
                granted,
            );
            let waiters = inner
                .site_waiting
                .borrow_mut()
                .remove(&origin)
                .unwrap_or_default();
            for waiter in waiters {
                match waiter {
                    SiteWaiter::Request(id) => site_answer(&inner, origin.clone(), id, granted),
                    SiteWaiter::Permission(finish) => finish(granted),
                }
            }
            reconcile_service(&inner);
        });
    }

    fn answer_site_waiter(&self, origin: String, waiter: SiteWaiter, granted: bool) {
        match waiter {
            SiteWaiter::Request(id) => self.site_answer(origin, id, granted),
            SiteWaiter::Permission(finish) => finish(granted),
        }
    }

    fn site_answer(&self, origin: String, id: u32, granted: bool) {
        site_answer(&self.inner, origin, id, granted);
    }
}

fn site_answer(inner: &Rc<GeoInner>, _origin: String, id: u32, granted: bool) {
    if !granted {
        fail_request(
            inner,
            id,
            PERMISSION_DENIED,
            "Location permission was denied for this origin",
            true,
        );
        return;
    }
    {
        let mut requests = inner.requests.borrow_mut();
        let Some(request) = requests.get_mut(&id) else {
            return;
        };
        if request.stage != Stage::SiteGate {
            return;
        }
        request.stage = Stage::SystemGate
    };
    gate_system(inner, id);
}

fn ensure_manager(inner: &Rc<GeoInner>) -> Option<Retained<LocationManager>> {
    if let Some(manager) = inner.manager.borrow().as_ref() {
        return Some(manager.clone());
    }
    let manager = LocationManager::new()?;
    let delegate = MyBroLocationDelegate::new(inner.mtm, inner);
    manager.set_delegate(Some(&delegate));
    *inner.delegate.borrow_mut() = Some(delegate);
    *inner.manager.borrow_mut() = Some(manager.clone());
    Some(manager)
}

fn usage_description_present() -> bool {
    // Apple documents NSLocationUsageDescription for macOS. The WhenInUse key
    // is accepted as a second form because CoreLocation's cross-platform
    // requestWhenInUseAuthorization documentation names it and some macOS
    // versions have honored it.
    for key in [
        "NSLocationUsageDescription",
        "NSLocationWhenInUseUsageDescription",
    ] {
        // Foundation's public NSBundle info-dictionary lookup.
        if NSBundle::mainBundle()
            .objectForInfoDictionaryKey(&NSString::from_str(key))
            .is_some()
        {
            return true;
        }
    }
    false
}

fn gate_system(inner: &Rc<GeoInner>, id: u32) {
    if inner.shutdown.get() {
        return;
    }
    if !usage_description_present() {
        fail_request(
            inner,
            id,
            PERMISSION_DENIED,
            "The host app does not declare location usage in its Info.plist",
            true,
        );
        return;
    }
    if !LocationManager::location_services_enabled() {
        fail_request(
            inner,
            id,
            POSITION_UNAVAILABLE,
            "Location services are unavailable",
            true,
        );
        return;
    }
    let Some(manager) = ensure_manager(inner) else {
        fail_request(
            inner,
            id,
            POSITION_UNAVAILABLE,
            "CoreLocation is unavailable",
            true,
        );
        return;
    };
    match manager.authorization_status() {
        // kCLAuthorizationStatusAuthorizedAlways/Authorized = 3;
        // kCLAuthorizationStatusAuthorizedWhenInUse = 4 (not produced on macOS,
        // but accepting it is harmless if a shared runtime ever reports it).
        3 | 4 => activate_request(inner, id),
        // kCLAuthorizationStatusRestricted = 1, Denied = 2.
        1 | 2 => fail_request(
            inner,
            id,
            PERMISSION_DENIED,
            "The host app is not authorized to use location services",
            true,
        ),
        // kCLAuthorizationStatusNotDetermined = 0. Apple documents macOS
        // authorization as automatic when a location service starts, so the
        // request must not remain queued behind requestWhenInUseAuthorization:
        // call that documented API and start the service as the trigger.
        0 => {
            if !inner.authorization_requested.replace(true) {
                manager.request_when_in_use_authorization();
            }
            activate_request(inner, id);
        }
        _ => fail_request(
            inner,
            id,
            POSITION_UNAVAILABLE,
            "CoreLocation returned an unknown authorization state",
            true,
        ),
    }
}

fn activate_request(inner: &Rc<GeoInner>, id: u32) {
    {
        let mut requests = inner.requests.borrow_mut();
        let Some(request) = requests.get_mut(&id) else {
            return;
        };
        if request.stage == Stage::Active {
            return;
        }
        request.stage = Stage::Active
    };
    reconcile_service(inner);
}

fn did_change_authorization(inner: &Rc<GeoInner>, manager: &LocationManager) {
    // Services are already started in notDetermined state because that is the
    // documented macOS prompt trigger. The important transition here is a
    // later denial/restriction, which invalidates every active request.
    if matches!(manager.authorization_status(), 1 | 2) {
        fail_all_requests(
            inner,
            PERMISSION_DENIED,
            "The host app is not authorized to use location services",
        );
    }
}

fn active_requests(inner: &Rc<GeoInner>) -> Vec<(u32, bool, bool, u64)> {
    let mut active: Vec<_> = inner
        .requests
        .borrow()
        .iter()
        .filter_map(|(id, request)| {
            (request.stage == Stage::Active).then_some((
                *id,
                request.watch,
                request.options.enable_high_accuracy,
                request.order,
            ))
        })
        .collect();
    active.sort_by_key(|(_, _, _, order)| *order);
    active
}

fn reconcile_service(inner: &Rc<GeoInner>) {
    if inner.shutdown.get() {
        return;
    }
    let active = active_requests(inner);
    let has_watch = active.iter().any(|(_, watch, _, _)| *watch);
    let next_get = active
        .iter()
        .find(|(_, watch, _, _)| !*watch)
        .map(|(id, _, high, _)| (*id, *high));
    let Some(manager) = inner.manager.borrow().as_ref().cloned() else {
        return;
    };
    if has_watch {
        let high = active.iter().any(|(_, _, high, _)| *high);
        // Starting updates cancels an outstanding requestLocation
        // (documented CoreLocation behavior); that single request stays
        // active and is answered from the continuous stream instead.
        manager.set_desired_accuracy(desired_accuracy(high));
        if let ServiceMode::Single(id) = inner.mode.get() {
            inner.suppressed_single_error.set(Some(id));
        }
        if inner.mode.get() != ServiceMode::Continuous {
            inner.mode.set(ServiceMode::Continuous);
            manager.start_updating();
        }
        return;
    }
    if inner.mode.get() == ServiceMode::Continuous {
        manager.stop_updating();
        inner.mode.set(ServiceMode::Idle);
    }
    if let Some((id, high)) = next_get {
        if inner.mode.get() == ServiceMode::Idle {
            manager.set_desired_accuracy(desired_accuracy(high));
            manager.request_location();
            inner.mode.set(ServiceMode::Single(id));
        }
        return;
    }
    if inner.mode.get() != ServiceMode::Idle {
        manager.stop_updating();
        inner.mode.set(ServiceMode::Idle);
    }
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |duration| duration.as_secs_f64() * 1000.0)
}

fn finite(value: f64) -> JsonValue {
    if value.is_finite() {
        json!(value)
    } else {
        JsonValue::Null
    }
}

fn finite_nonnegative(value: f64) -> JsonValue {
    if value.is_finite() && value >= 0.0 {
        json!(value)
    } else {
        JsonValue::Null
    }
}

/// Converts the last public `CLLocation` properties to the web payload shape.
/// Negative CoreLocation accuracy/course/speed sentinels become JSON null;
/// a location with invalid coordinates or horizontal accuracy is no fix.
fn position_payload(location: &Location) -> Option<(JsonValue, f64)> {
    let coordinate = location.coordinate();
    let horizontal_accuracy = location.horizontal_accuracy();
    if !coordinate.latitude.is_finite()
        || !coordinate.longitude.is_finite()
        || !horizontal_accuracy.is_finite()
        || horizontal_accuracy < 0.0
        || coordinate.latitude.abs() > 90.0
        || coordinate.longitude.abs() > 180.0
    {
        return None;
    }
    let altitude = location.altitude();
    let vertical_accuracy = location.vertical_accuracy();
    let course = location.course();
    let speed = location.speed();
    let seconds = location.timestamp()?.timeIntervalSince1970();
    if !seconds.is_finite() {
        return None;
    }
    let timestamp_ms = (seconds * 1000.0).round();
    let altitude_valid = vertical_accuracy.is_finite() && vertical_accuracy >= 0.0;
    let position = json!({
        "coords": {
            "latitude": coordinate.latitude,
            "longitude": coordinate.longitude,
            "accuracy": horizontal_accuracy,
            "altitude": if altitude_valid { finite(altitude) } else { JsonValue::Null },
            "altitudeAccuracy": if altitude_valid { finite_nonnegative(vertical_accuracy) } else { JsonValue::Null },
            "heading": finite_nonnegative(course),
            "speed": finite_nonnegative(speed),
        },
        "timestamp": timestamp_ms,
    });
    Some((position, timestamp_ms))
}

fn acceptable(request: &GeoRequest, timestamp_ms: f64) -> bool {
    let age = (now_ms() - timestamp_ms).max(0.0);
    if request.options.maximum_age_ms == 0.0 {
        age <= CURRENT_FIX_GRACE_MS
    } else {
        age <= request.options.maximum_age_ms
    }
}

fn respond(inner: &Rc<GeoInner>, id: u32, payload: &JsonValue) {
    let Some(web) = inner.web.borrow().as_ref().and_then(objc2::rc::Weak::load) else {
        return;
    };
    let (Ok(id), Ok(payload)) = (serde_json::to_string(&id), serde_json::to_string(payload)) else {
        return;
    };
    // JSON is a subset of JavaScript; both operands are serializer output,
    // never string interpolation of page or location data.
    let script = format!(
        "typeof window.__mybroGeoDispatch === 'function' && window.__mybroGeoDispatch({id},{payload});"
    );
    evaluate_javascript(&web, &script);
}

fn position_response(position: &JsonValue) -> JsonValue {
    json!({ "position": position, "fatal": false })
}

fn error_response(code: u32, message: &str, fatal: bool) -> JsonValue {
    json!({
        "error": { "code": code, "message": message },
        "fatal": fatal,
    })
}

fn succeed_request(inner: &Rc<GeoInner>, id: u32, position: &JsonValue) {
    let remove = {
        let mut requests = inner.requests.borrow_mut();
        let Some(request) = requests.get_mut(&id) else {
            return;
        };
        request.answered_once = true;
        request.timeout_generation = request.timeout_generation.wrapping_add(1);
        !request.watch
    };
    if remove {
        inner.requests.borrow_mut().remove(&id);
    }
    respond(inner, id, &position_response(position));
}

fn fail_request(inner: &Rc<GeoInner>, id: u32, code: u32, message: &str, fatal: bool) {
    let remove = {
        let mut requests = inner.requests.borrow_mut();
        let Some(request) = requests.get_mut(&id) else {
            return;
        };
        request.answered_once = true;
        request.timeout_generation = request.timeout_generation.wrapping_add(1);
        fatal || !request.watch
    };
    if remove {
        inner.requests.borrow_mut().remove(&id);
        if inner.mode.get() == ServiceMode::Single(id) {
            inner.mode.set(ServiceMode::Idle);
        }
    }
    respond(inner, id, &error_response(code, message, fatal));
    if remove {
        reconcile_service(inner);
    }
}

fn fail_all_requests(inner: &Rc<GeoInner>, code: u32, message: &str) {
    let ids: Vec<u32> = inner.requests.borrow().keys().copied().collect();
    for id in ids {
        fail_request(inner, id, code, message, true);
    }
}

fn did_update_locations(inner: &Rc<GeoInner>, locations: &NSArray<Location>) {
    if inner.shutdown.get() {
        return;
    }
    let Some(location) = locations.lastObject() else {
        return;
    };
    let Some((position, timestamp_ms)) = position_payload(&location) else {
        return;
    };
    // A delivered fix supersedes any pending cancellation-error suppression.
    inner.suppressed_single_error.set(None);
    match inner.mode.get() {
        ServiceMode::Single(id) => {
            let usable = inner
                .requests
                .borrow()
                .get(&id)
                .is_some_and(|request| acceptable(request, timestamp_ms));
            inner.mode.set(ServiceMode::Idle);
            if usable {
                succeed_request(inner, id, &position);
            } else {
                fail_request(
                    inner,
                    id,
                    POSITION_UNAVAILABLE,
                    "No sufficiently recent location was available",
                    true,
                );
            }
            reconcile_service(inner);
        }
        ServiceMode::Continuous => {
            let matching: Vec<u32> = inner
                .requests
                .borrow()
                .iter()
                .filter_map(|(id, request)| {
                    (request.stage == Stage::Active && acceptable(request, timestamp_ms))
                        .then_some(*id)
                })
                .collect();
            for id in matching {
                succeed_request(inner, id, &position);
            }
            reconcile_service(inner);
        }
        ServiceMode::Idle => {}
    }
}

fn did_fail_with_error(inner: &Rc<GeoInner>, error: &NSError) {
    if inner.shutdown.get() {
        return;
    }
    // CoreLocation's documented CLError values: locationUnknown = 0,
    // denied = 1, network = 2.
    let code = error.code();
    // Starting continuous updates deliberately cancels an outstanding
    // requestLocation (documented CoreLocation behavior). That cancellation is
    // not a location failure: the request is now served by the continuous
    // stream, so consume one expected locationUnknown callback. Authorization
    // errors are never treated as cancellation noise.
    if code == 0
        && let Some(id) = inner.suppressed_single_error.replace(None)
        && inner.requests.borrow().get(&id).is_some_and(|request| {
            request.stage == Stage::Active && inner.mode.get() == ServiceMode::Continuous
        })
    {
        return;
    }
    if code == 1 {
        fail_all_requests(inner, PERMISSION_DENIED, "Location access was denied");
        reconcile_service(inner);
        return;
    }
    let web_code = POSITION_UNAVAILABLE;
    let message = if code == 0 {
        "The location is currently unavailable"
    } else {
        "The location could not be determined"
    };
    match inner.mode.get() {
        ServiceMode::Single(id) => {
            inner.mode.set(ServiceMode::Idle);
            fail_request(inner, id, web_code, message, true);
        }
        ServiceMode::Continuous => {
            let gets: Vec<u32> = inner
                .requests
                .borrow()
                .iter()
                .filter_map(|(id, request)| {
                    (request.stage == Stage::Active && !request.watch).then_some(*id)
                })
                .collect();
            for id in gets {
                fail_request(inner, id, web_code, message, true);
            }
            let watches: Vec<u32> = inner
                .requests
                .borrow()
                .iter()
                .filter_map(|(id, request)| {
                    (request.stage == Stage::Active && request.watch && !request.answered_once)
                        .then_some(*id)
                })
                .collect();
            for id in watches {
                fail_request(inner, id, web_code, message, false);
            }
        }
        ServiceMode::Idle => {}
    }
    reconcile_service(inner);
}

fn schedule_timeout(inner: &Rc<GeoInner>, id: u32, timeout_ms: f64, generation: u64) {
    let weak = Rc::downgrade(inner);
    let pending = dispatch2::MainThreadBound::new(weak, inner.mtm);
    // A timeout too long for the clock (or infinite) waits as long as it can.
    let nanoseconds =
        num_traits::cast::<f64, i64>(timeout_ms.max(0.0) * 1_000_000.0).unwrap_or(i64::MAX);
    let when = dispatch2::DispatchTime::NOW.time(nanoseconds);
    if let Err(error) = dispatch2::DispatchQueue::main().after(when, move || {
        dispatch2::run_on_main(move |mtm| {
            let weak = pending.into_inner(mtm);
            let Some(inner) = weak.upgrade() else { return };
            timeout_request(&inner, id, generation);
        });
    }) {
        log::warn!("mybro/webview: geolocation timeout could not be scheduled: {error:?}");
    }
}

fn timeout_request(inner: &Rc<GeoInner>, id: u32, generation: u64) {
    if inner.shutdown.get() {
        return;
    }
    let valid =
        inner.requests.borrow().get(&id).is_some_and(|request| {
            request.timeout_generation == generation && !request.answered_once
        });
    if !valid {
        return;
    }
    fail_request(inner, id, TIMEOUT, "The location request timed out", false);
}

/// Canonical `scheme://host[:port]` text of WebKit's documented
/// `WKSecurityOrigin` object. The JSON body of a page message is page controlled
/// and is never consulted for this key.
pub(super) fn security_origin_string(origin: &WKSecurityOrigin) -> String {
    let protocol = WKSecurityOriginExt::protocol(origin)
        .map_or_default(|value| value.to_string().to_lowercase());
    let host =
        WKSecurityOriginExt::host(origin).map_or_default(|value| value.to_string().to_lowercase());
    let port = WKSecurityOriginExt::port(origin);
    if protocol.is_empty() {
        return String::new();
    }
    if host.is_empty() {
        return format!("{protocol}://");
    }
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host
    };
    let default_port = (protocol == "http" && port == 80) || (protocol == "https" && port == 443);
    if port > 0 && !default_port {
        format!("{protocol}://{host}:{port}")
    } else {
        format!("{protocol}://{host}")
    }
}

/// The origin WebKit attributes to the script message through its frameInfo.
pub(super) fn script_message_origin(message: &WKScriptMessage) -> String {
    let Some(frame) = message.frame_info() else {
        return String::new();
    };
    let Some(origin) = frame.security_origin() else {
        return String::new();
    };
    security_origin_string(&origin)
}

#[cfg(test)]
mod tests {
    use super::{MAX_TIMEOUT_MS, MAXIMUM_AGE_CAP_MS, parse_options};
    use serde_json::json;

    #[test]
    fn options_are_validated_and_clamped() {
        let options = parse_options(Some(&json!({
            "enableHighAccuracy": true,
            "timeout": 120_000,
            "maximumAge": 10_000_000,
        })));
        assert!(options.enable_high_accuracy);
        assert_eq!(options.timeout_ms, Some(MAX_TIMEOUT_MS));
        assert_eq!(
            options.maximum_age_ms.to_bits(),
            MAXIMUM_AGE_CAP_MS.to_bits()
        );

        let negative = parse_options(Some(&json!({ "timeout": -10, "maximumAge": -20 })));
        assert_eq!(negative.timeout_ms, Some(0.0));
        assert_eq!(negative.maximum_age_ms, 0.0);
    }

    #[test]
    fn malformed_options_fall_back_to_web_defaults() {
        let options = parse_options(Some(
            &json!({ "enableHighAccuracy": "yes", "timeout": "10" }),
        ));
        assert!(!options.enable_high_accuracy);
        assert_eq!(options.timeout_ms, None);
        assert_eq!(options.maximum_age_ms, 0.0);
        assert_eq!(parse_options(None), super::GeoOptions::default());
    }
}
