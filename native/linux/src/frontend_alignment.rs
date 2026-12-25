use reqwest::{
    blocking::Client,
    header::{HeaderMap, HeaderValue, CACHE_CONTROL},
    redirect::Policy,
    Url,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Read, Write},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::Duration,
};
use tauri::AppHandle;

const REQUIRED_PATHS: &[&str] = &[
    "index.html",
    "api/index.html",
    "api/webapp-client.json",
    "collaboration/index.html",
    "collaboration/webapp-client.json",
];
const MAX_BUILD_INFO_BYTES: usize = 65_536;
const MAX_MANIFEST_BYTES: usize = 8_388_608;
const MAX_MANIFEST_FILES: usize = 10_000;
const MAX_TOTAL_BYTES: u64 = 1_000_000_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AssetSource {
    Embedded,
    Directory(PathBuf),
}

pub struct FrontendRootState {
    pub active: AssetSource,
    pub pending: Option<AssetSource>,
    pub retained: Vec<AssetSource>,
}

impl FrontendRootState {
    pub fn new(active: AssetSource) -> Self {
        Self {
            active,
            pending: None,
            retained: Vec::new(),
        }
    }

    pub fn promote_pending(&mut self) -> bool {
        let Some(pending) = self.pending.take() else {
            return false;
        };
        let previous = std::mem::replace(&mut self.active, pending);
        if previous != self.active {
            self.retained
                .retain(|entry| entry != &previous && entry != &self.active);
            self.retained.insert(0, previous);
        }
        true
    }

    pub fn live_directory_names(&self) -> HashSet<String> {
        let mut names = HashSet::new();
        for source in std::iter::once(&self.active)
            .chain(self.pending.iter())
            .chain(self.retained.iter())
        {
            if let AssetSource::Directory(dir) = source {
                if let Some(name) = dir.file_name().and_then(|value| value.to_str()) {
                    names.insert(name.to_owned());
                }
            }
        }
        names
    }
}

pub type SharedFrontendRoot = Arc<RwLock<FrontendRootState>>;

pub trait BundledAssets: Send + Sync {
    fn read(&self, path: &str) -> Option<Vec<u8>>;
}

pub struct TauriBundledAssets {
    app: AppHandle,
}

impl TauriBundledAssets {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl BundledAssets for TauriBundledAssets {
    fn read(&self, path: &str) -> Option<Vec<u8>> {
        self.app
            .asset_resolver()
            .get(path.to_owned())
            .map(|asset| asset.bytes)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct ManifestReference {
    manifest: String,
    bytes: usize,
    sha256: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct BuildInfo {
    revision: String,
    version: String,
    #[serde(rename = "builtAt")]
    built_at: String,
    update: ManifestReference,
}

#[derive(Clone, Debug, Deserialize)]
struct AssetEntry {
    path: String,
    bytes: u64,
    sha256: String,
}

#[derive(Clone, Debug, Deserialize)]
struct Manifest {
    revision: String,
    version: String,
    files: Vec<AssetEntry>,
}

#[derive(Clone, Debug)]
struct Snapshot {
    source: AssetSource,
    info: BuildInfo,
    manifest: Manifest,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Selection {
    bundled: String,
    active: String,
    previous: Option<String>,
}

enum PreparedAlignment {
    AlreadyAligned {
        bundled_hash: String,
        active_hash: String,
    },
    Staged {
        source: AssetSource,
        bundled_hash: String,
        active_hash: String,
        previous_hash: Option<String>,
    },
    Unavailable,
}

pub struct FrontendAligner {
    storage: PathBuf,
    bundled: Arc<dyn BundledAssets>,
}

impl FrontendAligner {
    pub fn new(storage: PathBuf, bundled: Arc<dyn BundledAssets>) -> Self {
        Self { storage, bundled }
    }

    /// Restores the last verified aligned frontend on startup without making network requests.
    /// A newly installed app's bundled frontend automatically supersedes older selections.
    pub fn restore_initial_source(&self) -> AssetSource {
        self.cleanup_incomplete_staging_directories();
        let Ok(bundled) = self.load_snapshot(&AssetSource::Embedded) else {
            return AssetSource::Embedded;
        };
        let selection_path = self.storage.join("selection.json");
        let Ok(bytes) = read_regular_file(&selection_path, 4096) else {
            return AssetSource::Embedded;
        };
        let selection: Selection = match serde_json::from_slice(&bytes) {
            Ok(selection) => selection,
            Err(error) => {
                eprintln!("Clanky could not read saved frontend alignment selection: {error}");
                return AssetSource::Embedded;
            }
        };
        if !is_hash(&selection.bundled, 64)
            || !is_hash(&selection.active, 64)
            || selection
                .previous
                .as_deref()
                .is_some_and(|value| !is_hash(value, 64))
        {
            return AssetSource::Embedded;
        }
        if selection.bundled != bundled.info.update.sha256 {
            return AssetSource::Embedded;
        }
        if selection.active == bundled.info.update.sha256 {
            return AssetSource::Embedded;
        }
        match self.load_verified_saved_snapshot(&selection.active) {
            Ok(snapshot) => snapshot.source,
            Err(error) => {
                eprintln!("Clanky could not restore aligned frontend: {error}");
                if let Some(previous) = selection.previous {
                    if previous == bundled.info.update.sha256 {
                        return AssetSource::Embedded;
                    }
                    if let Ok(snapshot) = self.load_verified_saved_snapshot(&previous) {
                        return snapshot.source;
                    }
                }
                AssetSource::Embedded
            }
        }
    }

    fn prepare_alignment(
        &self,
        endpoint: &Url,
        active_source: &AssetSource,
    ) -> PreparedAlignment {
        let Ok(bundled) = self.load_snapshot(&AssetSource::Embedded) else {
            return PreparedAlignment::Unavailable;
        };
        let Ok(active) = self.load_snapshot(active_source) else {
            return PreparedAlignment::Unavailable;
        };
        let source_url = frontend_endpoint_base(endpoint);
        let Ok(info_client) = build_http_client(&source_url, Duration::from_secs(5)) else {
            return PreparedAlignment::Unavailable;
        };
        let info = match fetch_build_info(&info_client, &source_url) {
            Ok(info) => info,
            Err(error) => {
                eprintln!("Clanky frontend alignment skipped for {endpoint}: {error}");
                return PreparedAlignment::Unavailable;
            }
        };

        if is_aligned(&info, &active.info) {
            return PreparedAlignment::AlreadyAligned {
                bundled_hash: bundled.info.update.sha256,
                active_hash: active.info.update.sha256,
            };
        }

        if is_aligned(&info, &bundled.info) {
            let previous = match active_source {
                AssetSource::Directory(dir) if dir.parent() == Some(self.storage.as_path()) => {
                    Some(active.info.update.sha256)
                }
                _ => None,
            };
            return PreparedAlignment::Staged {
                source: AssetSource::Embedded,
                bundled_hash: bundled.info.update.sha256.clone(),
                active_hash: bundled.info.update.sha256,
                previous_hash: previous,
            };
        }

        let Ok(download_client) = build_http_client(&source_url, Duration::from_secs(30)) else {
            return PreparedAlignment::Unavailable;
        };
        let staged = match self.stage_snapshot(&download_client, &source_url, &info, &active, &bundled) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                eprintln!("Clanky frontend alignment skipped for {endpoint}: {error}");
                return PreparedAlignment::Unavailable;
            }
        };
        let previous = match active_source {
            AssetSource::Directory(dir)
                if dir.parent() == Some(self.storage.as_path())
                    && active.info.update.sha256 != info.update.sha256 =>
            {
                Some(active.info.update.sha256)
            }
            _ => None,
        };
        PreparedAlignment::Staged {
            source: staged.source,
            bundled_hash: bundled.info.update.sha256,
            active_hash: info.update.sha256,
            previous_hash: previous,
        }
    }

    fn stage_snapshot(
        &self,
        client: &Client,
        source_url: &Url,
        info: &BuildInfo,
        active: &Snapshot,
        bundled: &Snapshot,
    ) -> Result<Snapshot, String> {
        let target = self.storage.join(&info.update.sha256);
        if target.exists() {
            match self.load_verified_saved_snapshot(&info.update.sha256) {
                Ok(cached)
                    if cached.info.revision == info.revision
                        && cached.info.version == info.version =>
                {
                    return Ok(cached);
                }
                Ok(_) => {}
                Err(error) => {
                    eprintln!("Clanky could not reuse cached aligned frontend: {error}");
                }
            }
        }

        let manifest_bytes = download_bytes(
            client,
            source_url,
            &info.update.manifest,
            info.update.bytes as u64,
        )?;
        let manifest = decode_manifest(&manifest_bytes, info)?;

        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.storage)
            .map_err(|error| format!("Cannot create frontend alignment storage: {error}"))?;
        let staging_dir = self
            .storage
            .join(format!("staging-{}", random_hex(12)));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&staging_dir)
            .map_err(|error| format!("Cannot create staging directory: {error}"))?;
        let _cleanup = DirGuard::new(staging_dir.clone());

        let mut local_candidates: HashMap<String, (AssetSource, String)> = HashMap::new();
        for snapshot in [bundled, active] {
            for asset in &snapshot.manifest.files {
                local_candidates.insert(
                    asset.sha256.clone(),
                    (snapshot.source.clone(), asset.path.clone()),
                );
            }
        }
        let mut verified_files: HashMap<String, PathBuf> = HashMap::new();

        for asset in &manifest.files {
            let destination = staging_dir.join(&asset.path);
            if let Some(parent) = destination.parent() {
                fs::create_dir_all(parent)
                    .map_err(|error| format!("Cannot create asset directory: {error}"))?;
            }
            if let Some(existing) = verified_files.get(&asset.sha256) {
                fs::copy(existing, &destination)
                    .map_err(|error| format!("Cannot copy reused asset {}: {error}", asset.path))?;
                continue;
            }
            let reused = if let Some((candidate_source, candidate_path)) =
                local_candidates.get(&asset.sha256)
            {
                self.read_source_file(candidate_source, candidate_path, asset.bytes)
                    .ok()
                    .filter(|bytes| {
                        bytes.len() as u64 == asset.bytes && sha256_hex(bytes) == asset.sha256
                    })
            } else {
                None
            };
            if let Some(bytes) = reused {
                fs::write(&destination, bytes)
                    .map_err(|error| format!("Cannot write reused asset {}: {error}", asset.path))?;
                verified_files.insert(asset.sha256.clone(), destination);
            } else {
                download_verified_file(client, source_url, asset, &destination)?;
                verified_files.insert(asset.sha256.clone(), destination);
            }
        }

        fs::write(staging_dir.join("frontend-update.json"), &manifest_bytes)
            .map_err(|error| format!("Cannot write staged manifest: {error}"))?;
        let encoded_info = serde_json::to_vec(info)
            .map_err(|error| format!("Cannot encode build-info.json: {error}"))?;
        fs::write(staging_dir.join("build-info.json"), encoded_info)
            .map_err(|error| format!("Cannot write staged build-info.json: {error}"))?;

        if target.exists() {
            fs::remove_dir_all(&target)
                .map_err(|error| format!("Cannot replace stale frontend cache: {error}"))?;
        }
        fs::rename(&staging_dir, &target)
            .map_err(|error| format!("Cannot finalize aligned frontend: {error}"))?;
        Ok(Snapshot {
            source: AssetSource::Directory(target),
            info: info.clone(),
            manifest,
        })
    }

    fn read_saved_selection(&self) -> Option<Selection> {
        let path = self.storage.join("selection.json");
        let bytes = read_regular_file(&path, 4096).ok()?;
        let selection: Selection = serde_json::from_slice(&bytes).ok()?;
        if !is_hash(&selection.bundled, 64)
            || !is_hash(&selection.active, 64)
            || selection
                .previous
                .as_deref()
                .is_some_and(|value| !is_hash(value, 64))
        {
            return None;
        }
        Some(selection)
    }

    fn commit_selection(
        &self,
        bundled_hash: &str,
        active_hash: &str,
        previous_hash: Option<&str>,
        preserve_existing_previous: bool,
        live_directory_names: &HashSet<String>,
    ) {
        if let Err(error) = fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.storage)
        {
            eprintln!("Clanky could not create frontend alignment storage: {error}");
            return;
        }
        let mut resolved_previous = previous_hash
            .filter(|value| *value != active_hash)
            .map(ToOwned::to_owned);
        if preserve_existing_previous && resolved_previous.is_none() {
            if let Some(existing) = self.read_saved_selection() {
                if existing.bundled == bundled_hash && existing.active == active_hash {
                    resolved_previous = existing
                        .previous
                        .filter(|value| value.as_str() != active_hash);
                }
            }
        }
        let selection = Selection {
            bundled: bundled_hash.to_owned(),
            active: active_hash.to_owned(),
            previous: resolved_previous.clone(),
        };
        let path = self.storage.join("selection.json");
        let write_result = (|| -> io::Result<()> {
            let mut file = tempfile::NamedTempFile::new_in(&self.storage)?;
            serde_json::to_writer(&mut file, &selection)
                .map_err(|error| io::Error::new(io::ErrorKind::Other, error))?;
            file.flush()?;
            file.as_file().sync_all()?;
            file.persist(&path).map_err(|error| error.error)?;
            Ok(())
        })();
        if let Err(error) = write_result {
            eprintln!("Clanky could not persist frontend alignment selection: {error}");
            return;
        }

        // Keep all live asset roots (active, pending, and retained) plus the saved previous snapshot intact.
        let mut retained = live_directory_names.clone();
        retained.insert(active_hash.to_owned());
        if let Some(previous) = resolved_previous {
            retained.insert(previous);
        }
        if let Ok(entries) = fs::read_dir(&self.storage) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(name_str) = name.to_str() else {
                    continue;
                };
                if is_hash(name_str, 64) && !retained.contains(name_str) {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }
    }

    fn cleanup_incomplete_staging_directories(&self) {
        let Ok(entries) = fs::read_dir(&self.storage) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if let Some(name_str) = name.to_str() {
                if name_str.starts_with("staging-") {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }
    }

    fn load_snapshot(&self, source: &AssetSource) -> Result<Snapshot, String> {
        let info_bytes = self.read_source_file(source, "build-info.json", MAX_BUILD_INFO_BYTES as u64)?;
        let info: BuildInfo = serde_json::from_slice(&info_bytes)
            .map_err(|error| format!("Invalid build-info.json: {error}"))?;
        validate_build_info(&info)?;
        let manifest_bytes = self.read_source_file(
            source,
            &info.update.manifest,
            info.update.bytes as u64,
        )?;
        let manifest = decode_manifest(&manifest_bytes, &info)?;
        for required in REQUIRED_PATHS {
            if !self.source_has_regular_file(source, required) {
                return Err(format!("The frontend snapshot is missing {required}."));
            }
        }
        Ok(Snapshot {
            source: source.clone(),
            info,
            manifest,
        })
    }

    fn load_verified_saved_snapshot(&self, identity: &str) -> Result<Snapshot, String> {
        let dir = self.storage.join(identity);
        let source = AssetSource::Directory(dir.clone());
        let snapshot = self.load_snapshot(&source)?;
        if snapshot.info.update.sha256 != identity {
            return Err("The saved frontend identity is invalid.".into());
        }
        for asset in &snapshot.manifest.files {
            verify_regular_file(&dir.join(&asset.path), asset)?;
        }
        Ok(snapshot)
    }

    fn read_source_file(&self, source: &AssetSource, path: &str, limit: u64) -> Result<Vec<u8>, String> {
        match source {
            AssetSource::Embedded => {
                let bytes = self
                    .bundled
                    .read(path)
                    .ok_or_else(|| format!("Embedded asset {path} is missing."))?;
                if bytes.len() as u64 > limit {
                    return Err(format!("Embedded asset {path} exceeds size limit."));
                }
                Ok(bytes)
            }
            AssetSource::Directory(dir) => read_regular_file(&dir.join(path), limit),
        }
    }

    fn source_has_regular_file(&self, source: &AssetSource, path: &str) -> bool {
        match source {
            AssetSource::Embedded => self.bundled.read(path).is_some(),
            AssetSource::Directory(dir) => fs::symlink_metadata(dir.join(path))
                .map(|meta| meta.file_type().is_file())
                .unwrap_or(false),
        }
    }
}

struct CoordinatorState {
    endpoint: Option<Url>,
    generation: u64,
    checking: bool,
}

pub struct FrontendAlignmentCoordinator {
    aligner: Arc<FrontendAligner>,
    roots: SharedFrontendRoot,
    token: String,
    state: Mutex<CoordinatorState>,
    notify_ready: Arc<dyn Fn(bool) + Send + Sync>,
}

impl FrontendAlignmentCoordinator {
    pub fn new(
        storage: PathBuf,
        bundled: Arc<dyn BundledAssets>,
        roots: SharedFrontendRoot,
        notify_ready: Arc<dyn Fn(bool) + Send + Sync>,
    ) -> Self {
        let aligner = Arc::new(FrontendAligner::new(storage, bundled));
        let initial = aligner.restore_initial_source();
        {
            let mut guard = roots.write().expect("frontend root lock");
            guard.active = initial;
            guard.pending = None;
        }
        Self {
            aligner,
            roots,
            token: random_hex(32),
            state: Mutex::new(CoordinatorState {
                endpoint: None,
                generation: 0,
                checking: false,
            }),
            notify_ready,
        }
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn is_ready(&self) -> bool {
        self.roots
            .read()
            .expect("frontend root lock")
            .pending
            .is_some()
    }

    pub fn on_root_promoted(&self) {
        (self.notify_ready)(false);
    }

    pub fn set_endpoint(self: &Arc<Self>, raw: Option<&str>) {
        let parsed = normalize_controller_endpoint(raw);
        let should_check = {
            let mut state = self.state.lock().expect("alignment coordinator lock");
            if state.endpoint == parsed {
                if parsed.is_some() && !state.checking {
                    state.generation += 1;
                    state.checking = true;
                    Some((parsed.clone().unwrap(), state.generation))
                } else {
                    None
                }
            } else {
                state.endpoint = parsed.clone();
                state.generation += 1;
                {
                    let mut roots = self.roots.write().expect("frontend root lock");
                    roots.pending = None;
                }
                (self.notify_ready)(false);
                if let Some(url) = parsed {
                    state.checking = true;
                    Some((url, state.generation))
                } else {
                    state.checking = false;
                    None
                }
            }
        };
        if let Some((endpoint, generation)) = should_check {
            self.spawn_check(endpoint, generation);
        }
    }

    pub fn recheck(self: &Arc<Self>) {
        let check = {
            let mut state = self.state.lock().expect("alignment coordinator lock");
            if let (Some(endpoint), false) = (state.endpoint.clone(), state.checking) {
                state.generation += 1;
                state.checking = true;
                Some((endpoint, state.generation))
            } else {
                None
            }
        };
        if let Some((endpoint, generation)) = check {
            self.spawn_check(endpoint, generation);
        }
    }

    fn spawn_check(self: &Arc<Self>, endpoint: Url, generation: u64) {
        let coordinator = Arc::clone(self);
        let spawn = std::thread::Builder::new()
            .name("clanky-frontend-alignment".into())
            .spawn(move || {
                let active = coordinator
                    .roots
                    .read()
                    .expect("frontend root lock")
                    .active
                    .clone();
                let prepared = coordinator.aligner.prepare_alignment(&endpoint, &active);
                let ready = {
                    let mut state = coordinator.state.lock().expect("alignment coordinator lock");
                    if state.generation != generation {
                        return;
                    }
                    state.checking = false;
                    if state.endpoint.as_ref() != Some(&endpoint) {
                        return;
                    }
                    match prepared {
                        PreparedAlignment::Staged {
                            source: next,
                            bundled_hash,
                            active_hash,
                            previous_hash,
                        } => {
                            let (already_active, live_names) = {
                                let mut roots =
                                    coordinator.roots.write().expect("frontend root lock");
                                let already_active = next == roots.active;
                                roots.pending = if already_active { None } else { Some(next) };
                                (already_active, roots.live_directory_names())
                            };
                            coordinator.aligner.commit_selection(
                                &bundled_hash,
                                &active_hash,
                                if already_active {
                                    None
                                } else {
                                    previous_hash.as_deref()
                                },
                                already_active,
                                &live_names,
                            );
                            Some(!already_active)
                        }
                        PreparedAlignment::AlreadyAligned {
                            bundled_hash,
                            active_hash,
                        } => {
                            let live_names = {
                                let mut roots =
                                    coordinator.roots.write().expect("frontend root lock");
                                roots.pending = None;
                                roots.live_directory_names()
                            };
                            coordinator.aligner.commit_selection(
                                &bundled_hash,
                                &active_hash,
                                None,
                                true,
                                &live_names,
                            );
                            Some(false)
                        }
                        PreparedAlignment::Unavailable => None,
                    }
                };
                if let Some(ready) = ready {
                    (coordinator.notify_ready)(ready);
                }
            });
        if let Err(error) = spawn {
            eprintln!("Clanky could not start frontend alignment thread: {error}");
            let mut state = self.state.lock().expect("alignment coordinator lock");
            if state.generation == generation {
                state.checking = false;
            }
        }
    }
}

pub fn normalize_controller_endpoint(raw: Option<&str>) -> Option<Url> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let url = Url::parse(trimmed).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    match url.scheme() {
        "https" => Some(url),
        "http" if matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1") => Some(url),
        _ => None,
    }
}

fn frontend_endpoint_base(endpoint: &Url) -> Url {
    let mut base = endpoint.clone();
    let trimmed = base.path().trim_end_matches('/');
    base.set_path(&format!("{trimmed}/api/frontend/"));
    base.set_query(None);
    base.set_fragment(None);
    base
}

fn is_aligned(server: &BuildInfo, local: &BuildInfo) -> bool {
    let development =
        server.version.ends_with("-development") || local.version.ends_with("-development");
    if !development {
        server.version == local.version && server.revision == local.revision
    } else {
        server.update.sha256 == local.update.sha256
    }
}

fn allows_url(source: &Url, candidate: &Url) -> bool {
    let prefix = if source.path().ends_with('/') {
        source.path().to_owned()
    } else {
        format!("{}/", source.path())
    };
    candidate.scheme() == source.scheme()
        && candidate.host_str() == source.host_str()
        && candidate.port_or_known_default() == source.port_or_known_default()
        && candidate.path().starts_with(&prefix)
        && candidate.username().is_empty()
        && candidate.password().is_none()
}

fn build_http_client(source: &Url, timeout: Duration) -> Result<Client, String> {
    let allowed = source.clone();
    let mut headers = HeaderMap::new();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    Client::builder()
        .default_headers(headers)
        .connect_timeout(Duration::from_secs(5))
        .timeout(timeout)
        .redirect(Policy::custom(move |attempt| {
            if attempt.previous().len() >= 5 || !allows_url(&allowed, attempt.url()) {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|error| format!("Cannot create HTTP client: {error}"))
}

fn fetch_build_info(client: &Client, source: &Url) -> Result<BuildInfo, String> {
    let bytes = download_bytes(client, source, "build-info.json", MAX_BUILD_INFO_BYTES as u64)?;
    let info: BuildInfo = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Invalid controller build-info.json: {error}"))?;
    validate_build_info(&info)?;
    Ok(info)
}

fn download_bytes(
    client: &Client,
    source: &Url,
    path: &str,
    limit: u64,
) -> Result<Vec<u8>, String> {
    let url = source
        .join(path)
        .map_err(|error| format!("Invalid asset URL {path}: {error}"))?;
    if !allows_url(source, &url) {
        return Err(format!("Blocked frontend asset URL {path}."));
    }
    let response = client
        .get(url)
        .send()
        .map_err(|error| format!("Request for {path} failed: {error}"))?;
    if !response.status().is_success() || !allows_url(source, response.url()) {
        return Err(format!(
            "Frontend asset {path} returned HTTP {}.",
            response.status().as_u16()
        ));
    }
    if response.content_length().is_some_and(|length| length > limit) {
        return Err(format!("Frontend asset {path} exceeded its expected size."));
    }
    let mut data = Vec::new();
    response
        .take(limit.saturating_add(1))
        .read_to_end(&mut data)
        .map_err(|error| format!("Failed reading {path}: {error}"))?;
    if data.len() as u64 > limit {
        return Err(format!("Frontend asset {path} exceeded its expected size."));
    }
    Ok(data)
}

fn download_verified_file(
    client: &Client,
    source: &Url,
    asset: &AssetEntry,
    destination: &Path,
) -> Result<(), String> {
    let url = source
        .join(&asset.path)
        .map_err(|error| format!("Invalid asset URL {}: {error}", asset.path))?;
    if !allows_url(source, &url) {
        return Err(format!("Blocked frontend asset URL {}.", asset.path));
    }
    let mut response = client
        .get(url)
        .send()
        .map_err(|error| format!("Request for {} failed: {error}", asset.path))?;
    if !response.status().is_success() || !allows_url(source, response.url()) {
        return Err(format!(
            "Frontend asset {} returned HTTP {}.",
            asset.path,
            response.status().as_u16()
        ));
    }
    if response
        .content_length()
        .is_some_and(|length| length > asset.bytes)
    {
        return Err(format!(
            "Frontend asset {} exceeded its expected size.",
            asset.path
        ));
    }
    let mut file = File::create(destination)
        .map_err(|error| format!("Cannot create staged asset {}: {error}", asset.path))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 65_536];
    let mut written: u64 = 0;
    loop {
        let read = response
            .read(&mut buffer)
            .map_err(|error| format!("Failed reading {}: {error}", asset.path))?;
        if read == 0 {
            break;
        }
        written = written.saturating_add(read as u64);
        if written > asset.bytes {
            return Err(format!(
                "Frontend asset {} exceeded its expected size.",
                asset.path
            ));
        }
        hasher.update(&buffer[..read]);
        file.write_all(&buffer[..read])
            .map_err(|error| format!("Cannot write staged asset {}: {error}", asset.path))?;
    }
    file.flush()
        .map_err(|error| format!("Cannot flush staged asset {}: {error}", asset.path))?;
    if written != asset.bytes {
        return Err(format!(
            "Frontend asset {} size mismatch (expected {}, got {written}).",
            asset.path, asset.bytes
        ));
    }
    let digest = format!("{:x}", hasher.finalize());
    if digest != asset.sha256 {
        return Err(format!(
            "Frontend asset {} failed integrity verification.",
            asset.path
        ));
    }
    Ok(())
}

fn validate_build_info(info: &BuildInfo) -> Result<(), String> {
    if !is_hash(&info.revision, 40)
        || info.version.trim().is_empty()
        || info.built_at.is_empty()
        || info.update.manifest != "frontend-update.json"
        || !is_hash(&info.update.sha256, 64)
        || info.update.bytes == 0
        || info.update.bytes > MAX_MANIFEST_BYTES
    {
        return Err("The frontend build metadata is invalid.".into());
    }
    Ok(())
}

fn decode_manifest(bytes: &[u8], info: &BuildInfo) -> Result<Manifest, String> {
    if bytes.len() != info.update.bytes || sha256_hex(bytes) != info.update.sha256 {
        return Err("The frontend manifest failed integrity verification.".into());
    }
    let manifest: Manifest = serde_json::from_slice(bytes)
        .map_err(|error| format!("Invalid frontend manifest JSON: {error}"))?;
    if manifest.revision != info.revision
        || manifest.version != info.version
        || manifest.files.is_empty()
        || manifest.files.len() > MAX_MANIFEST_FILES
    {
        return Err("The frontend manifest does not match this build.".into());
    }
    let mut seen_paths = HashSet::new();
    let mut sizes_by_hash: HashMap<String, u64> = HashMap::new();
    let mut total: u64 = 0;
    let mut exact_paths = HashSet::new();
    for asset in &manifest.files {
        let invalid_component = asset
            .path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..");
        let lower = asset.path.to_lowercase();
        if invalid_component
            || asset.path.contains('\\')
            || asset.path.chars().any(char::is_control)
            || asset.path.len() > 4096
            || lower == "build-info.json"
            || lower == "frontend-update.json"
            || !seen_paths.insert(lower)
            || !is_hash(&asset.sha256, 64)
            || sizes_by_hash
                .get(&asset.sha256)
                .is_some_and(|size| *size != asset.bytes)
            || asset.bytes > MAX_TOTAL_BYTES.saturating_sub(total)
        {
            return Err("The frontend manifest contains an invalid asset.".into());
        }
        sizes_by_hash.insert(asset.sha256.clone(), asset.bytes);
        total += asset.bytes;
        exact_paths.insert(asset.path.as_str());
    }
    for required in REQUIRED_PATHS {
        if !exact_paths.contains(required) {
            return Err("The frontend manifest is missing required application files.".into());
        }
    }
    Ok(manifest)
}

fn read_regular_file(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|error| format!("Cannot stat {}: {error}", path.display()))?;
    if !meta.file_type().is_file() || meta.len() > limit {
        return Err(format!("Invalid frontend file type or size: {}", path.display()));
    }
    fs::read(path).map_err(|error| format!("Cannot read {}: {error}", path.display()))
}

fn verify_regular_file(path: &Path, asset: &AssetEntry) -> Result<(), String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|error| format!("Cannot stat {}: {error}", asset.path))?;
    if !meta.file_type().is_file() || meta.len() != asset.bytes {
        return Err(format!(
            "Frontend asset {} has an invalid type or size.",
            asset.path
        ));
    }
    let mut file = File::open(path)
        .map_err(|error| format!("Cannot open {}: {error}", asset.path))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 65_536];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("Cannot read {}: {error}", asset.path))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    if format!("{:x}", hasher.finalize()) != asset.sha256 {
        return Err(format!(
            "Frontend asset {} failed integrity verification.",
            asset.path
        ));
    }
    Ok(())
}

fn is_hash(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn random_hex(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    if let Ok(mut urandom) = File::open("/dev/urandom") {
        let _ = urandom.read_exact(&mut buf);
    } else {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        for (index, byte) in buf.iter_mut().enumerate() {
            *byte = ((nanos >> ((index % 16) * 8)) as u8) ^ (index as u8);
        }
    }
    let mut hex = String::with_capacity(num_bytes * 2);
    for byte in buf {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

struct DirGuard {
    path: PathBuf,
}

impl DirGuard {
    fn new(path: PathBuf) -> Self {
        Self { path }
    }
}

impl Drop for DirGuard {
    fn drop(&mut self) {
        if self.path.exists() {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
    use tiny_http::{Response, Server};

    const TIMEOUT: Duration = Duration::from_secs(5);

    struct MapBundledAssets {
        files: HashMap<String, Vec<u8>>,
    }

    impl BundledAssets for MapBundledAssets {
        fn read(&self, path: &str) -> Option<Vec<u8>> {
            self.files.get(path).cloned()
        }
    }

    fn make_package(major: u8) -> HashMap<String, Vec<u8>> {
        let version = format!("{major}.0.0");
        let revision = format!("{major:040x}");
        let marker = format!("v{major}");
        let mut content = HashMap::new();
        content.insert(
            "index.html".into(),
            format!("<html>{marker}</html>").into_bytes(),
        );
        content.insert(
            "api/index.html".into(),
            format!("<html>api-{marker}</html>").into_bytes(),
        );
        content.insert(
            "api/webapp-client.json".into(),
            br#"{"mode":"remote"}"#.to_vec(),
        );
        content.insert(
            "collaboration/index.html".into(),
            format!("<html>collab-{marker}</html>").into_bytes(),
        );
        content.insert(
            "collaboration/webapp-client.json".into(),
            br#"{"mode":"external"}"#.to_vec(),
        );
        content.insert(
            format!("api/app-{marker}.js"),
            format!("console.log({marker:?});").into_bytes(),
        );

        let mut sorted: Vec<(&String, &Vec<u8>)> = content.iter().collect();
        sorted.sort_by(|a, b| a.0.cmp(b.0));
        let manifest_files: Vec<serde_json::Value> = sorted
            .iter()
            .map(|(path, bytes)| {
                serde_json::json!({
                    "path": path,
                    "bytes": bytes.len(),
                    "sha256": sha256_hex(bytes),
                })
            })
            .collect();
        let manifest_bytes = serde_json::to_vec(&serde_json::json!({
            "revision": revision,
            "version": version,
            "builtAt": "2026-01-01T00:00:00Z",
            "files": manifest_files,
        }))
        .unwrap();
        let build_info_bytes = serde_json::to_vec(&serde_json::json!({
            "revision": revision,
            "version": version,
            "builtAt": "2026-01-01T00:00:00Z",
            "update": {
                "manifest": "frontend-update.json",
                "bytes": manifest_bytes.len(),
                "sha256": sha256_hex(&manifest_bytes),
            }
        }))
        .unwrap();
        content.insert("frontend-update.json".into(), manifest_bytes);
        content.insert("build-info.json".into(), build_info_bytes);
        content
    }

    struct MockController {
        server: Arc<Server>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl MockController {
        fn bind() -> Self {
            Self {
                server: Arc::new(Server::http("127.0.0.1:0").unwrap()),
                handle: None,
            }
        }

        fn serve(mut self, files: HashMap<String, Vec<u8>>) -> Self {
            let server = Arc::clone(&self.server);
            self.handle = Some(std::thread::spawn(move || {
                for request in server.incoming_requests() {
                    let url_path = request.url().split('?').next().unwrap_or("");
                    if let Some(rel) = url_path.strip_prefix("/api/frontend/") {
                        if let Some(body) = files.get(rel) {
                            let _ = request.respond(Response::from_data(body.clone()));
                            continue;
                        }
                    }
                    let _ = request.respond(Response::empty(404));
                }
            }));
            self
        }
    }

    impl Drop for MockController {
        fn drop(&mut self) {
            if let Some(handle) = self.handle.take() {
                self.server.unblock();
                handle.join().unwrap();
            }
        }
    }

    struct Alignment {
        coordinator: Arc<FrontendAlignmentCoordinator>,
        ready: Receiver<bool>,
    }

    impl Alignment {
        fn new(storage: &Path) -> Self {
            let (notify, ready) = mpsc::channel();
            let coordinator = Arc::new(FrontendAlignmentCoordinator::new(
                storage.to_path_buf(),
                Arc::new(MapBundledAssets {
                    files: make_package(1),
                }),
                Arc::new(RwLock::new(FrontendRootState::new(AssetSource::Embedded))),
                Arc::new(move |value| notify.send(value).unwrap()),
            ));
            Self { coordinator, ready }
        }

        fn connect(&self, controller: &MockController) {
            let addr = controller.server.server_addr().to_ip().unwrap();
            self.coordinator
                .set_endpoint(Some(&format!("http://{addr}")));
            // Changing endpoints clears readiness before the check starts.
            assert_eq!(self.ready.recv_timeout(TIMEOUT), Ok(false));
        }

        fn stage(&self, controller: &MockController) -> AssetSource {
            self.connect(controller);
            assert_eq!(self.ready.recv_timeout(TIMEOUT), Ok(true));
            assert!(self.coordinator.is_ready());
            let roots = self.coordinator.roots.read().unwrap();
            roots.pending.clone().unwrap()
        }

        fn stage_directory(&self, controller: &MockController) -> PathBuf {
            match self.stage(controller) {
                AssetSource::Directory(dir) => dir,
                AssetSource::Embedded => panic!("expected staged directory, got bundled assets"),
            }
        }

        fn expect_silent_completion(self) {
            // Workers own the remaining coordinator references and its only sender.
            drop(self.coordinator);
            assert_eq!(
                self.ready.recv_timeout(TIMEOUT),
                Err(RecvTimeoutError::Disconnected)
            );
        }
    }

    #[test]
    fn aligns_stages_restores_and_returns_to_bundled() {
        let storage = tempfile::tempdir().unwrap();
        let alignment = Alignment::new(storage.path());
        let aligner = &alignment.coordinator.aligner;

        assert_eq!(aligner.restore_initial_source(), AssetSource::Embedded);

        // Controller serving v2.0.0 should trigger download and stage a directory root.
        let controller_v2 = MockController::bind().serve(make_package(2));
        let staged_dir = alignment.stage_directory(&controller_v2);
        assert_eq!(
            fs::read_to_string(staged_dir.join("api/index.html")).unwrap(),
            "<html>api-v2</html>"
        );

        // Next launch restores the aligned v2.0.0 root without network I/O.
        assert_eq!(
            aligner.restore_initial_source(),
            AssetSource::Directory(staged_dir)
        );

        // Already aligned when checking v2.0.0 again with active == staged_dir.
        let roots = &alignment.coordinator.roots;
        assert!(roots.write().unwrap().promote_pending());
        alignment.coordinator.recheck();
        assert_eq!(alignment.ready.recv_timeout(TIMEOUT), Ok(false));

        // Connecting back to a v1.0.0 controller matching bundled stages Embedded without downloading.
        let controller_v1 = MockController::bind().serve(make_package(1));
        assert_eq!(alignment.stage(&controller_v1), AssetSource::Embedded);
        assert_eq!(aligner.restore_initial_source(), AssetSource::Embedded);
    }

    #[test]
    fn rejects_tampered_assets_and_handles_missing_endpoint_silently() {
        let storage = tempfile::tempdir().unwrap();
        let mut tampered = make_package(2);
        let mut oversized = tampered.clone();
        tampered.get_mut("api/app-v2.js").unwrap()[0] ^= 1;
        oversized.get_mut("api/app-v2.js").unwrap().push(b'!');

        // Unchanged manifest with wrong digest or size, or an older controller returning 404.
        for files in [tampered, oversized, HashMap::new()] {
            let alignment = Alignment::new(storage.path());
            let aligner = Arc::clone(&alignment.coordinator.aligner);
            let controller = MockController::bind().serve(files);
            alignment.connect(&controller);
            alignment.expect_silent_completion();
            assert_eq!(aligner.restore_initial_source(), AssetSource::Embedded);
        }
    }

    #[test]
    fn upgraded_bundled_app_supersedes_saved_selection() {
        let storage = tempfile::tempdir().unwrap();
        let alignment = Alignment::new(storage.path());
        let controller_v2 = MockController::bind().serve(make_package(2));
        alignment.stage_directory(&controller_v2);

        // App binary upgraded to v3.0.0 bundled frontend supersedes saved v2 selection.
        let aligner_v3 = FrontendAligner::new(
            storage.path().to_path_buf(),
            Arc::new(MapBundledAssets {
                files: make_package(3),
            }),
        );
        assert_eq!(aligner_v3.restore_initial_source(), AssetSource::Embedded);
    }

    #[test]
    fn preserves_previous_snapshot_across_already_aligned_rechecks() {
        let storage = tempfile::tempdir().unwrap();
        let alignment = Alignment::new(storage.path());
        let aligner = &alignment.coordinator.aligner;
        let roots = &alignment.coordinator.roots;

        let ctrl_v2 = MockController::bind().serve(make_package(2));
        let dir_v2 = alignment.stage_directory(&ctrl_v2);
        assert!(roots.write().unwrap().promote_pending());

        // Align from active v2 to v3; previous should become v2.
        let ctrl_v3 = MockController::bind().serve(make_package(3));
        let dir_v3 = alignment.stage_directory(&ctrl_v3);

        // After activating v3, an already-aligned recheck must retain v2 as previous.
        assert!(roots.write().unwrap().promote_pending());
        alignment.coordinator.recheck();
        assert_eq!(alignment.ready.recv_timeout(TIMEOUT), Ok(false));

        // An already open v2 document can still request its script after v3 promotion.
        {
            let roots = roots.read().unwrap();
            let live = roots.live_directory_names();
            assert!(live.contains(dir_v2.file_name().unwrap().to_str().unwrap()));
            let script = roots.retained.iter().find_map(|source| match source {
                AssetSource::Directory(dir) => fs::read_to_string(dir.join("api/app-v2.js")).ok(),
                AssetSource::Embedded => None,
            });
            assert_eq!(script.as_deref(), Some(r#"console.log("v2");"#));
        }
        let saved = aligner.read_saved_selection().expect("saved selection");
        assert_eq!(
            saved.previous.as_deref(),
            dir_v2.file_name().and_then(|value| value.to_str())
        );

        // Corrupting v3 must fall back to verified v2 rather than the older bundle.
        fs::write(dir_v3.join("api/app-v3.js"), b"corrupted").unwrap();
        assert_eq!(
            aligner.restore_initial_source(),
            AssetSource::Directory(dir_v2)
        );
    }

    #[test]
    fn coordinator_guards_stale_checks_before_promotion() {
        let storage = tempfile::tempdir().unwrap();
        let alignment = Alignment::new(storage.path());
        let roots = Arc::clone(&alignment.coordinator.roots);
        let aligner = Arc::clone(&alignment.coordinator.aligner);

        // Hold the v2 build-info request while the faster v3 check commits.
        let v2_files = make_package(2);
        let v2_dir = storage
            .path()
            .join(sha256_hex(&v2_files["frontend-update.json"]));
        let slow = MockController::bind();
        alignment.connect(&slow);
        let request = slow
            .server
            .recv_timeout(TIMEOUT)
            .unwrap()
            .expect("v2 build info");

        let fast = MockController::bind().serve(make_package(3));
        let v3_dir = alignment.stage_directory(&fast);

        // Release stale v2 check; it must not overwrite selection.json or prune v3.
        request
            .respond(Response::from_data(v2_files["build-info.json"].clone()))
            .unwrap();
        let _slow = slow.serve(v2_files);
        alignment.expect_silent_completion();
        assert!(v2_dir.exists(), "stale v2 download must finish");
        assert_eq!(
            aligner.restore_initial_source(),
            AssetSource::Directory(v3_dir.clone())
        );

        assert!(roots.write().unwrap().promote_pending());
        let live = roots.read().unwrap().live_directory_names();
        assert!(live.contains(v3_dir.file_name().unwrap().to_str().unwrap()));
    }
}
