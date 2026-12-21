//! G41 - the in-app update checker behind the idle auto-updater.
//!
//! There is no Tauri updater plugin in this shell. This module is the minimal path the
//! `IdleUpdate` state machine in `always_on.rs` needs: read a `latest.json` manifest from a
//! configured URL, compare its version with this build's, tell the UI when an update is available,
//! download and verify the installer, and (on Windows) launch it when the person is idle.
//!
//! DEFAULT-OFF. `ORBO_UPDATE_URL` being unset is the normal state and means the checker does
//! nothing at all: no request, no background thread, no UI. Setting it to an http(s) URL is the
//! opt-in. Tests never touch the network; every HTTP call here goes through an injected `Fetcher`
//! so the parser, the semver comparison, the sha256 check and the download-orchestration are
//! covered with fakes.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::always_on::IdleUpdate;

/// The environment variable that turns the update checker on. Unset = disabled.
pub const UPDATE_URL_ENV: &str = "ORBO_UPDATE_URL";

/// How often the background loop re-reads the manifest. Six hours: an update is noticed the same
/// day without polling anybody's server every minute.
pub const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

/// One platform's download in the manifest.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct UpdateFile {
    pub url: String,
    pub sha256: String,
    #[serde(default)]
    pub size: Option<u64>,
}

/// The `latest.json` manifest. `platforms` keys are `<os>-<arch>` (e.g. `windows-x86_64`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct UpdateManifest {
    pub version: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub pub_date: Option<String>,
    #[serde(default)]
    pub platforms: BTreeMap<String, UpdateFile>,
}

/// The shape the window receives on the `update:available` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateAvailable {
    pub version: String,
    pub notes: Option<String>,
    pub url: String,
    pub sha256: String,
    pub size: Option<u64>,
}

/// What a check found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckOutcome {
    /// The configured manifest is not newer than this build.
    UpToDate { latest: String },
    /// A newer build exists for this platform.
    Available(UpdateAvailable),
    /// The manifest is newer, but has no entry for this platform's installer.
    NoFileForPlatform { version: String },
}

/// A parsed version: `major.minor.patch` with an optional `-prerelease` and `+build` suffix.
/// Build metadata is ignored in ordering, as semver requires.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub prerelease: Vec<String>,
}

impl Version {
    pub fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim().trim_start_matches('v');
        let without_build = trimmed.split('+').next().unwrap_or(trimmed);
        let (core, prerelease) = match without_build.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (without_build, None),
        };
        let mut parts = core.split('.');
        let major = parts.next()?.parse().ok()?;
        let minor = parts.next()?.parse().ok()?;
        let patch = parts.next()?.parse().ok()?;
        if parts.next().is_some() {
            return None;
        }
        let prerelease = match prerelease {
            Some(pre) if !pre.is_empty() => pre.split('.').map(str::to_string).collect(),
            Some(_) => return None,
            None => Vec::new(),
        };
        Some(Self {
            major,
            minor,
            patch,
            prerelease,
        })
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.prerelease.is_empty() {
            write!(f, "-{}", self.prerelease.join("."))?;
        }
        Ok(())
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        let core =
            (self.major, self.minor, self.patch).cmp(&(other.major, other.minor, other.patch));
        if core != Ordering::Equal {
            return core;
        }
        match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
            // A release outranks any prerelease of the same core.
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Greater,
            (false, true) => Ordering::Less,
            (false, false) => {
                for (left, right) in self.prerelease.iter().zip(other.prerelease.iter()) {
                    let ordering = match (left.parse::<u64>(), right.parse::<u64>()) {
                        (Ok(a), Ok(b)) => a.cmp(&b),
                        (Ok(_), Err(_)) => Ordering::Less,
                        (Err(_), Ok(_)) => Ordering::Greater,
                        (Err(_), Err(_)) => left.cmp(right),
                    };
                    if ordering != Ordering::Equal {
                        return ordering;
                    }
                }
                self.prerelease.len().cmp(&other.prerelease.len())
            }
        }
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// The `<os>-<arch>` key the manifest uses for a target.
pub fn platform_key(os: &str, arch: &str) -> String {
    format!("{os}-{arch}")
}

/// This build's platform key (`windows-x86_64`, `macos-aarch64`, `linux-x86_64`, …).
pub fn this_platform() -> String {
    platform_key(std::env::consts::OS, std::env::consts::ARCH)
}

/// Parse a `latest.json` manifest. Rejects a manifest whose version or any file sha256 is not
/// well-formed, so a typo in the manifest cannot become a "download anything" instruction.
pub fn parse_manifest(bytes: &[u8]) -> Result<UpdateManifest, String> {
    let manifest: UpdateManifest = serde_json::from_slice(bytes)
        .map_err(|error| format!("invalid update manifest: {error}"))?;
    if Version::parse(&manifest.version).is_none() {
        return Err(format!(
            "invalid update manifest: version '{}' is not semver",
            manifest.version
        ));
    }
    for (platform, file) in &manifest.platforms {
        if file.sha256.len() != 64 || !file.sha256.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(format!(
                "invalid update manifest: {platform} sha256 is not a 64-character hex digest"
            ));
        }
        if !file.url.starts_with("https://") {
            return Err(format!(
                "invalid update manifest: {platform} url must be https"
            ));
        }
    }
    Ok(manifest)
}

/// Compare the manifest with the current build. `current` is this build's version
/// (`env!("CARGO_PKG_VERSION")` in the shell), `platform` is [`this_platform`].
pub fn evaluate(
    manifest: &UpdateManifest,
    current: &str,
    platform: &str,
) -> Result<CheckOutcome, String> {
    let latest = Version::parse(&manifest.version)
        .ok_or_else(|| format!("invalid update version '{}'", manifest.version))?;
    let now =
        Version::parse(current).ok_or_else(|| format!("invalid current version '{current}'"))?;
    if latest <= now {
        return Ok(CheckOutcome::UpToDate {
            latest: manifest.version.clone(),
        });
    }
    let Some(file) = manifest.platforms.get(platform) else {
        return Ok(CheckOutcome::NoFileForPlatform {
            version: manifest.version.clone(),
        });
    };
    Ok(CheckOutcome::Available(UpdateAvailable {
        version: manifest.version.clone(),
        notes: manifest.notes.clone(),
        url: file.url.clone(),
        sha256: file.sha256.to_ascii_lowercase(),
        size: file.size,
    }))
}

/// Whether the update checker is enabled for this process: an http(s) `ORBO_UPDATE_URL`.
pub fn configured_url(env: &BTreeMap<String, String>) -> Option<String> {
    let raw = env.get(UPDATE_URL_ENV)?.trim();
    if raw.starts_with("https://") || raw.starts_with("http://") {
        Some(raw.to_string())
    } else {
        None
    }
}

/// The network seam. `get(url)` returns the body bytes, bounded by the caller.
pub trait Fetcher: Send + Sync {
    fn get(&self, url: &str, limit: usize) -> Result<Vec<u8>, String>;
}

/// The real fetcher: `reqwest::blocking` with a 30 s timeout and a hard body ceiling.
pub struct HttpFetcher;

impl Fetcher for HttpFetcher {
    fn get(&self, url: &str, limit: usize) -> Result<Vec<u8>, String> {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|error| error.to_string())?;
        let response = client.get(url).send().map_err(|error| error.to_string())?;
        if !response.status().is_success() {
            return Err(format!("HTTP {}", response.status()));
        }
        if let Some(length) = response.content_length() {
            if length > limit as u64 {
                return Err("response is too large".into());
            }
        }
        let mut body = Vec::new();
        use std::io::Read;
        response
            .take(limit as u64 + 1)
            .read_to_end(&mut body)
            .map_err(|error| error.to_string())?;
        if body.len() > limit {
            return Err("response is too large".into());
        }
        Ok(body)
    }
}

/// Run one check against the configured manifest URL.
pub fn check_for_update(
    fetcher: &dyn Fetcher,
    manifest_url: &str,
    current: &str,
    platform: &str,
) -> Result<CheckOutcome, String> {
    let bytes = fetcher.get(manifest_url, 256 * 1024)?;
    let manifest = parse_manifest(&bytes)?;
    evaluate(&manifest, current, platform)
}

/// Download the installer and confirm it is exactly the bytes the manifest named.
pub fn download_verified(
    fetcher: &dyn Fetcher,
    update: &UpdateAvailable,
    destination: &Path,
) -> Result<PathBuf, String> {
    let limit = update
        .size
        .map(|size| size as usize + 1024)
        .unwrap_or(512 * 1024 * 1024);
    let bytes = fetcher.get(&update.url, limit)?;
    let digest = Sha256::digest(&bytes);
    let got: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    if got != update.sha256 {
        return Err(format!(
            "downloaded installer did not match the manifest (expected {}, got {got})",
            update.sha256
        ));
    }
    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temporary = destination.with_extension("download");
    std::fs::write(&temporary, &bytes).map_err(|error| error.to_string())?;
    std::fs::rename(&temporary, destination).map_err(|error| error.to_string())?;
    Ok(destination.to_path_buf())
}

/// The installer filename for a platform key.
pub fn installer_name(version: &str, platform: &str) -> String {
    let extension = if platform.starts_with("windows") {
        "exe"
    } else if platform.starts_with("macos") {
        "dmg"
    } else {
        "AppImage"
    };
    format!("orbo-{version}-{platform}.{extension}")
}

/// What launching the installer did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchOutcome {
    /// The installer was started; the app should quit so it can replace it.
    Launched,
    /// Not Windows (or not a Windows installer): the file is downloaded and verified, and the
    /// person opens it themselves. The UI is told the update is ready.
    Manual(String),
}

/// Launch the verified installer on Windows. Non-Windows targets return `Manual` with the path:
/// the verification is still real, the launch is left to the person (a `.dmg` needs mounting).
pub fn launch_installer(path: &Path) -> Result<LaunchOutcome, String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new(path)
            .spawn()
            .map(|_| LaunchOutcome::Launched)
            .map_err(|error| format!("could not start the installer: {error}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(LaunchOutcome::Manual(path.display().to_string()))
    }
}

/// The install gate: an available update may install only once `IdleUpdate` says the person is
/// idle (no turn in flight, window in the tray, five quiet minutes). `pending` is set when the
/// download completes, so the same predicate the unit tests pin is the one the loop obeys.
pub fn ready_to_install(update: &mut IdleUpdate, now: std::time::Instant) -> bool {
    update.take_install(now, crate::always_on::IDLE_BEFORE_UPDATE)
}

/// The window's update state, as the shell reports it over the `update:state` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateState {
    pub phase: UpdatePhase,
    pub version: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdatePhase {
    Disabled,
    Idle,
    Checking,
    Available,
    Downloading,
    Ready,
    Installing,
    Failed,
}

impl Default for UpdateState {
    fn default() -> Self {
        Self {
            phase: UpdatePhase::Disabled,
            version: None,
            error: None,
        }
    }
}

/// The opt-in shell loop. Does nothing when `ORBO_UPDATE_URL` is unset. Otherwise it checks,
/// announces `update:available`, downloads and verifies, waits for the idle gate, then launches
/// (Windows) or reports the verified file (elsewhere). `report` pushes every state to the window.
pub fn run_update_loop(
    env: &BTreeMap<String, String>,
    current: &str,
    destination: &Path,
    report: &dyn Fn(UpdateState),
    fetcher: &dyn Fetcher,
    mut idle: IdleUpdate,
    mut wait: impl FnMut(Duration),
) {
    let Some(url) = configured_url(env) else {
        report(UpdateState::default());
        return;
    };
    let platform = this_platform();
    report(UpdateState {
        phase: UpdatePhase::Checking,
        version: None,
        error: None,
    });
    let outcome = match check_for_update(fetcher, &url, current, &platform) {
        Ok(outcome) => outcome,
        Err(error) => {
            report(UpdateState {
                phase: UpdatePhase::Failed,
                version: None,
                error: Some(error),
            });
            return;
        }
    };
    let CheckOutcome::Available(update) = outcome else {
        report(UpdateState {
            phase: UpdatePhase::Idle,
            version: None,
            error: None,
        });
        return;
    };
    report(UpdateState {
        phase: UpdatePhase::Available,
        version: Some(update.version.clone()),
        error: None,
    });
    report(UpdateState {
        phase: UpdatePhase::Downloading,
        version: Some(update.version.clone()),
        error: None,
    });
    let file = destination.join(installer_name(&update.version, &platform));
    if let Err(error) = download_verified(fetcher, &update, &file) {
        report(UpdateState {
            phase: UpdatePhase::Failed,
            version: Some(update.version),
            error: Some(error),
        });
        return;
    }
    idle.update_ready();
    report(UpdateState {
        phase: UpdatePhase::Ready,
        version: Some(update.version.clone()),
        error: None,
    });
    // Poll until the person has been idle long enough; the real loop sleeps and re-checks.
    let mut waited = 0u64;
    while !ready_to_install(&mut idle, std::time::Instant::now()) {
        wait(Duration::from_secs(30));
        waited += 1;
        // Ten minutes past the five-minute idle threshold is "they are away, not just quiet":
        // the install waits for the next check rather than forcing a window closed on somebody.
        if waited > 20 {
            return;
        }
    }
    report(UpdateState {
        phase: UpdatePhase::Installing,
        version: Some(update.version),
        error: None,
    });
    match launch_installer(&file) {
        Ok(LaunchOutcome::Launched) => {}
        Ok(LaunchOutcome::Manual(path)) => {
            report(UpdateState {
                phase: UpdatePhase::Ready,
                version: None,
                error: Some(format!("Installer verified at {path}")),
            });
        }
        Err(error) => {
            report(UpdateState {
                phase: UpdatePhase::Failed,
                version: None,
                error: Some(error),
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct FakeFetcher {
        responses: BTreeMap<String, Result<Vec<u8>, String>>,
        seen: Mutex<Vec<String>>,
    }

    impl FakeFetcher {
        fn new() -> Self {
            Self {
                responses: BTreeMap::new(),
                seen: Mutex::new(Vec::new()),
            }
        }
        fn with(mut self, url: &str, body: impl Into<Vec<u8>>) -> Self {
            self.responses.insert(url.into(), Ok(body.into()));
            self
        }
        fn failing(mut self, url: &str, error: &str) -> Self {
            self.responses.insert(url.into(), Err(error.into()));
            self
        }
    }

    impl Fetcher for FakeFetcher {
        fn get(&self, url: &str, _limit: usize) -> Result<Vec<u8>, String> {
            self.seen.lock().unwrap().push(url.to_string());
            self.responses
                .get(url)
                .cloned()
                .unwrap_or_else(|| Err(format!("no fake response for {url}")))
        }
    }

    fn hex(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    fn manifest(version: &str, url: &str, body: &[u8]) -> String {
        format!(
            r#"{{"version":"{version}","notes":"Fixes things","platforms":{{"windows-x86_64":{{"url":"{url}","sha256":"{}","size":{}}}}}}}"#,
            hex(body),
            body.len()
        )
    }

    #[test]
    fn semver_ordering_follows_the_spec() {
        let v = |s: &str| Version::parse(s).unwrap();
        assert!(v("0.2.0") > v("0.1.6"));
        assert!(v("1.0.0") > v("0.9.9"));
        assert!(v("0.1.10") > v("0.1.9"));
        assert!(v("1.0.0") > v("1.0.0-rc.1"));
        assert!(v("1.0.0-rc.2") > v("1.0.0-rc.1"));
        assert!(v("1.0.0-beta.2") > v("1.0.0-beta.1"));
        assert!(v("1.0.0-rc.1") > v("1.0.0-beta.9"));
        assert!(v("v1.2.3") == v("1.2.3"));
        assert!(v("1.2.3+build.5") == v("1.2.3"));
        assert!(Version::parse("not-a-version").is_none());
        assert!(Version::parse("1.2").is_none());
        assert!(Version::parse("1.2.3.4").is_none());
        assert!(Version::parse("1.2.3-").is_none());
    }

    #[test]
    fn a_newer_manifest_for_this_platform_is_available() {
        let body = b"installer-bytes";
        let url = "https://updates.example.test/orbo-0.2.0.exe";
        let manifest = manifest("0.2.0", url, body);
        let outcome = evaluate(
            &parse_manifest(manifest.as_bytes()).unwrap(),
            "0.1.6",
            "windows-x86_64",
        )
        .unwrap();
        assert_eq!(
            outcome,
            CheckOutcome::Available(UpdateAvailable {
                version: "0.2.0".into(),
                notes: Some("Fixes things".into()),
                url: url.into(),
                sha256: hex(body),
                size: Some(body.len() as u64),
            })
        );
    }

    #[test]
    fn the_same_or_older_version_is_up_to_date() {
        let manifest = manifest("0.1.6", "https://updates.example.test/a.exe", b"x");
        assert_eq!(
            evaluate(
                &parse_manifest(manifest.as_bytes()).unwrap(),
                "0.1.6",
                "windows-x86_64"
            ),
            Ok(CheckOutcome::UpToDate {
                latest: "0.1.6".into()
            })
        );
        assert!(matches!(
            evaluate(
                &parse_manifest(manifest.as_bytes()).unwrap(),
                "0.2.0",
                "windows-x86_64"
            ),
            Ok(CheckOutcome::UpToDate { .. })
        ));
    }

    #[test]
    fn a_manifest_without_this_platform_does_not_offer_a_download() {
        let manifest = manifest("0.2.0", "https://updates.example.test/a.exe", b"x");
        assert_eq!(
            evaluate(
                &parse_manifest(manifest.as_bytes()).unwrap(),
                "0.1.6",
                "macos-aarch64"
            ),
            Ok(CheckOutcome::NoFileForPlatform {
                version: "0.2.0".into()
            })
        );
    }

    #[test]
    fn a_malformed_manifest_is_refused() {
        assert!(parse_manifest(b"not json").is_err());
        assert!(parse_manifest(br#"{"version":"not-semver","platforms":{}}"#).is_err());
        // A short or non-hex digest, or a non-https URL, is refused before anything downloads.
        let bad_sha = br#"{"version":"0.2.0","platforms":{"windows-x86_64":{"url":"https://x.test/a.exe","sha256":"abc"}}}"#;
        assert!(parse_manifest(bad_sha).is_err());
        let bad_url = format!(
            r#"{{"version":"0.2.0","platforms":{{"windows-x86_64":{{"url":"http://x.test/a.exe","sha256":"{}"}}}}}}"#,
            "a".repeat(64)
        );
        assert!(parse_manifest(bad_url.as_bytes()).is_err());
    }

    #[test]
    fn the_checker_is_off_until_orbo_update_url_is_set() {
        assert_eq!(configured_url(&BTreeMap::new()), None);
        let mut env = BTreeMap::new();
        env.insert(UPDATE_URL_ENV.into(), "  ".into());
        assert_eq!(configured_url(&env), None);
        env.insert(UPDATE_URL_ENV.into(), "ftp://updates.example.test".into());
        assert_eq!(configured_url(&env), None);
        env.insert(
            UPDATE_URL_ENV.into(),
            "https://updates.example.test/latest.json".into(),
        );
        assert_eq!(
            configured_url(&env).as_deref(),
            Some("https://updates.example.test/latest.json")
        );
    }

    #[test]
    fn a_download_is_only_kept_when_its_sha256_matches() {
        let body = b"the-real-installer";
        let update = UpdateAvailable {
            version: "0.2.0".into(),
            notes: None,
            url: "https://updates.example.test/orbo.exe".into(),
            sha256: hex(body),
            size: Some(body.len() as u64),
        };
        let dir = std::env::temp_dir().join(format!("orbo-update-test-{}", rand::random::<u64>()));
        let good = FakeFetcher::new().with(&update.url, body.to_vec());
        let saved = download_verified(&good, &update, &dir.join("orbo.exe")).unwrap();
        assert_eq!(std::fs::read(&saved).unwrap(), body);

        let tampered = FakeFetcher::new().with(&update.url, b"the-evil-installer".to_vec());
        let error = download_verified(&tampered, &update, &dir.join("orbo.exe")).unwrap_err();
        assert!(error.contains("did not match the manifest"), "{error}");
        assert!(!dir.join("orbo.exe.download").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_loop_does_nothing_when_disabled_and_touches_no_network() {
        let fetcher = FakeFetcher::new();
        let states = std::sync::Mutex::new(Vec::new());
        run_update_loop(
            &BTreeMap::new(),
            "0.1.6",
            Path::new("unused"),
            &|state| states.lock().unwrap().push(state),
            &fetcher,
            IdleUpdate::new(std::time::Instant::now()),
            |_| {},
        );
        assert_eq!(*states.lock().unwrap(), vec![UpdateState::default()]);
        assert!(fetcher.seen.lock().unwrap().is_empty());
    }

    #[test]
    fn the_loop_announces_an_available_update_and_stops_when_never_idle() {
        let body = b"installer";
        let url = "https://updates.example.test/orbo-0.2.0.exe";
        let manifest_url = "https://updates.example.test/latest.json";
        let manifest = manifest("0.2.0", url, body);
        let fetcher = FakeFetcher::new()
            .with(manifest_url, manifest.into_bytes())
            .with(url, body.to_vec());
        let dir = std::env::temp_dir().join(format!("orbo-update-loop-{}", rand::random::<u64>()));
        let states = std::sync::Mutex::new(Vec::new());
        let mut env = BTreeMap::new();
        env.insert(UPDATE_URL_ENV.into(), manifest_url.into());
        // A person who is in the foreground is never idle: the download is verified and held,
        // and the installer is not launched.
        let mut idle = IdleUpdate::new(std::time::Instant::now());
        idle.set_foreground(true, std::time::Instant::now());
        run_update_loop(
            &env,
            "0.1.6",
            &dir,
            &|state| states.lock().unwrap().push(state),
            &fetcher,
            idle,
            |_| {},
        );
        let phases: Vec<UpdatePhase> = states
            .lock()
            .unwrap()
            .iter()
            .map(|state| state.phase)
            .collect();
        assert_eq!(
            phases,
            vec![
                UpdatePhase::Checking,
                UpdatePhase::Available,
                UpdatePhase::Downloading,
                UpdatePhase::Ready,
            ]
        );
        assert_eq!(states.lock().unwrap()[1].version.as_deref(), Some("0.2.0"));
        assert!(dir.join(installer_name("0.2.0", &this_platform())).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_failing_check_reports_failed_without_throwing() {
        let fetcher =
            FakeFetcher::new().failing("https://updates.example.test/latest.json", "HTTP 503");
        let mut env = BTreeMap::new();
        env.insert(
            UPDATE_URL_ENV.into(),
            "https://updates.example.test/latest.json".into(),
        );
        let states = std::sync::Mutex::new(Vec::new());
        run_update_loop(
            &env,
            "0.1.6",
            Path::new("unused"),
            &|state| states.lock().unwrap().push(state),
            &fetcher,
            IdleUpdate::new(std::time::Instant::now()),
            |_| {},
        );
        let states = states.lock().unwrap();
        assert_eq!(states.last().unwrap().phase, UpdatePhase::Failed);
        assert_eq!(states.last().unwrap().error.as_deref(), Some("HTTP 503"));
    }

    #[test]
    fn the_install_gate_is_the_idle_update_state_machine() {
        use crate::always_on::IDLE_BEFORE_UPDATE;
        let base = std::time::Instant::now();
        let mut update = IdleUpdate::new(base);
        update.update_ready();
        assert!(!ready_to_install(
            &mut update,
            base + Duration::from_secs(10)
        ));
        assert!(ready_to_install(&mut update, base + IDLE_BEFORE_UPDATE));
        assert!(!ready_to_install(&mut update, base + IDLE_BEFORE_UPDATE));
    }

    #[test]
    fn installer_names_carry_the_version_and_platform_extension() {
        assert_eq!(
            installer_name("0.2.0", "windows-x86_64"),
            "orbo-0.2.0-windows-x86_64.exe"
        );
        assert_eq!(
            installer_name("0.2.0", "macos-aarch64"),
            "orbo-0.2.0-macos-aarch64.dmg"
        );
        assert_eq!(
            installer_name("0.2.0", "linux-x86_64"),
            "orbo-0.2.0-linux-x86_64.AppImage"
        );
        assert_eq!(platform_key("windows", "x86_64"), "windows-x86_64");
    }
}
