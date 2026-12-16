use crate::{
    context_menu::{
        self, NativeContextMenuRequest, NativeContextMenuResponse, CONTEXT_MENU_SHOW_PATH,
        MAX_CONTEXT_MENU_BODY_BYTES,
    },
    frontend_alignment::{AssetSource, FrontendAlignmentCoordinator, SharedFrontendRoot},
    DesktopResult, SharedEndpoint,
};
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use serde_json::Value;
use socket2::{Domain, Socket, Type};
use std::{
    collections::HashSet,
    fs,
    io::Read,
    net::{Ipv4Addr, SocketAddrV4, TcpListener},
    path::Path,
    sync::Arc,
};
use tauri::{AppHandle, Url};
use tiny_http::{Header, Method, Request, Response, Server};

const ALIGNMENT_ENDPOINT_PATH: &str = "/__clanky_frontend_alignment/endpoint";
const ALIGNMENT_STATUS_PATH: &str = "/__clanky_frontend_alignment/status";

#[derive(Deserialize)]
struct AlignmentEndpointPayload {
    endpoint: Option<String>,
}

pub fn bind(port: u16) -> DesktopResult<TcpListener> {
    let bind = || -> std::io::Result<TcpListener> {
        let socket = Socket::new(Domain::IPV4, Type::STREAM, None)?;
        socket.set_reuse_address(true)?;
        socket.bind(&SocketAddrV4::new(Ipv4Addr::LOCALHOST, port).into())?;
        socket.listen(128)?;
        Ok(socket.into())
    };
    bind()
        .map_err(|error| format!("Cannot open the local Clanky interface on port {port}: {error}"))
}

pub fn serve(
    app: AppHandle,
    listener: TcpListener,
    endpoint: SharedEndpoint,
    roots: SharedFrontendRoot,
    alignment: Arc<FrontendAlignmentCoordinator>,
) -> DesktopResult<Url> {
    let address = listener.local_addr().map_err(|error| error.to_string())?;
    let origin = Url::parse(&format!("http://{address}/")).map_err(|error| error.to_string())?;
    let server = Server::from_listener(listener, None).map_err(|error| error.to_string())?;
    let paths: HashSet<String> = app
        .asset_resolver()
        .iter()
        .map(|(path, _)| path.trim_start_matches('/').to_owned())
        .collect();
    std::thread::Builder::new()
        .name("clanky-assets".into())
        .spawn(move || {
            let host = address.to_string();
            for request in server.incoming_requests() {
                if let Err(error) = respond(request, &app, &host, &endpoint, &paths, &roots, &alignment)
                {
                    if error.kind() != std::io::ErrorKind::BrokenPipe {
                        eprintln!("Clanky UI response failed: {error}");
                    }
                }
            }
        })
        .map_err(|error| format!("Cannot start the local Clanky interface: {error}"))?;
    Ok(origin)
}

fn asset_path(target: &str) -> Option<String> {
    let path = percent_decode_str(target.split('?').next()?)
        .decode_utf8()
        .ok()?;
    let relative = path.strip_prefix('/')?;
    if relative.starts_with('/')
        || relative.contains(['\\', '\0', '%'])
        || relative.split('/').any(|part| matches!(part, "." | ".."))
    {
        return None;
    }
    if relative.is_empty() || relative.ends_with('/') {
        Some(format!("{relative}index.html"))
    } else {
        Some(relative.to_owned())
    }
}

fn is_document_entry_path(relative: &str) -> bool {
    matches!(
        relative,
        "index.html" | "api/index.html" | "local/index.html" | "collaboration/index.html"
    )
}

fn has_valid_alignment_token(request: &Request, expected: &str) -> bool {
    let mut headers = request
        .headers()
        .iter()
        .filter(|header| header.field.equiv("X-Clanky-Alignment-Token"));
    headers.next().map(|header| header.value.as_str()) == Some(expected) && headers.next().is_none()
}

fn json_response(status: u16, body: &str) -> Response<std::io::Cursor<Vec<u8>>> {
    let mut response = Response::from_data(body.as_bytes().to_vec()).with_status_code(status);
    for (name, value) in [
        ("Content-Type", "application/json; charset=utf-8"),
        ("Cache-Control", "no-store"),
        ("X-Content-Type-Options", "nosniff"),
    ] {
        response.add_header(Header::from_bytes(name, value).expect("valid json response header"));
    }
    response
}

fn respond_alignment(
    mut request: Request,
    url_path: &str,
    alignment: &Arc<FrontendAlignmentCoordinator>,
) -> std::io::Result<()> {
    if !has_valid_alignment_token(&request, alignment.token()) {
        return request.respond(Response::empty(403));
    }
    match (request.method(), url_path) {
        (Method::Get, ALIGNMENT_STATUS_PATH) => {
            let body = if alignment.is_ready() {
                r#"{"ready":true}"#
            } else {
                r#"{"ready":false}"#
            };
            request.respond(json_response(200, body))
        }
        (Method::Post, ALIGNMENT_ENDPOINT_PATH) => {
            let mut body = Vec::new();
            if request.as_reader().take(4097).read_to_end(&mut body).is_err() || body.len() > 4096 {
                return request.respond(Response::empty(400));
            }
            let Ok(payload) = serde_json::from_slice::<AlignmentEndpointPayload>(&body) else {
                return request.respond(Response::empty(400));
            };
            alignment.set_endpoint(payload.endpoint.as_deref());
            request.respond(json_response(200, "{}"))
        }
        _ => request.respond(Response::empty(405)),
    }
}

fn respond_context_menu(
    mut request: Request,
    app: &AppHandle,
    alignment: &Arc<FrontendAlignmentCoordinator>,
) -> std::io::Result<()> {
    if !has_valid_alignment_token(&request, alignment.token()) {
        return request.respond(Response::empty(403));
    }
    if request.method() != &Method::Post {
        return request.respond(Response::empty(405));
    }
    let mut body = Vec::new();
    let max_read = (MAX_CONTEXT_MENU_BODY_BYTES + 1) as u64;
    if request.as_reader().take(max_read).read_to_end(&mut body).is_err()
        || body.len() > MAX_CONTEXT_MENU_BODY_BYTES
    {
        return request.respond(Response::empty(400));
    }
    let Ok(payload) = serde_json::from_slice::<NativeContextMenuRequest>(&body) else {
        return request.respond(Response::empty(400));
    };
    if !context_menu::validate_request(&payload) {
        return request.respond(Response::empty(400));
    }
    let app_handle = app.clone();
    std::thread::Builder::new()
        .name("clanky-context-menu".into())
        .spawn(move || {
            let response = match context_menu::show(&app_handle, payload) {
                Ok(selected_id) => {
                    let json = serde_json::to_string(&NativeContextMenuResponse { selected_id })
                        .unwrap_or_else(|_| r#"{"selectedId":null}"#.to_owned());
                    json_response(200, &json)
                }
                Err(error) => {
                    eprintln!("Clanky context menu failed: {error}");
                    Response::from_data(Vec::new()).with_status_code(500)
                }
            };
            if let Err(error) = request.respond(response) {
                if error.kind() != std::io::ErrorKind::BrokenPipe {
                    eprintln!("Clanky context menu response failed: {error}");
                }
            }
        })
        .map(|_| ())
        .map_err(std::io::Error::other)
}

fn respond(
    request: Request,
    app: &AppHandle,
    host: &str,
    endpoint: &SharedEndpoint,
    paths: &HashSet<String>,
    roots: &SharedFrontendRoot,
    alignment: &Arc<FrontendAlignmentCoordinator>,
) -> std::io::Result<()> {
    let mut hosts = request
        .headers()
        .iter()
        .filter(|header| header.field.equiv("Host"));
    if hosts.next().map(|header| header.value.as_str()) != Some(host) || hosts.next().is_some() {
        return request.respond(Response::empty(400));
    }
    let url_path = request.url().split('?').next().unwrap_or("").to_owned();
    if url_path == ALIGNMENT_ENDPOINT_PATH || url_path == ALIGNMENT_STATUS_PATH {
        return respond_alignment(request, &url_path, alignment);
    }
    if url_path == CONTEXT_MENU_SHOW_PATH {
        return respond_context_menu(request, app, alignment);
    }
    if !matches!(request.method(), Method::Get | Method::Head) {
        return request.respond(Response::empty(405));
    }
    let Some(relative) = asset_path(request.url()) else {
        return request.respond(Response::empty(400));
    };
    let is_document_entry = is_document_entry_path(&relative);
    if request.method() == &Method::Get && is_document_entry {
        let promoted = roots
            .write()
            .expect("frontend root lock")
            .promote_pending();
        if promoted {
            alignment.on_root_promoted();
        }
    }
    let local = relative.strip_prefix("local/");
    let local_endpoint =
        local.and_then(|_| endpoint.read().expect("controller endpoint lock").clone());
    if local.is_some() && local_endpoint.is_none() {
        return request.respond(Response::empty(404));
    }
    let path = local.map_or_else(|| relative.clone(), |path| format!("api/{path}"));
    let candidate_sources: Vec<AssetSource> = {
        let guard = roots.read().expect("frontend root lock");
        if is_document_entry {
            vec![guard.active.clone()]
        } else {
            std::iter::once(guard.active.clone())
                .chain(guard.retained.iter().cloned())
                .collect()
        }
    };

    let Some((raw_bytes, mime_type, csp_header)) =
        resolve_asset(&candidate_sources, app, paths, &path)
    else {
        return request.respond(Response::empty(404));
    };

    let body = if matches!(
        path.as_str(),
        "api/webapp-client.json" | "collaboration/webapp-client.json"
    ) {
        match bootstrap(&raw_bytes, local_endpoint.as_deref()) {
            Ok(body) => body,
            Err(error) => {
                eprintln!("Invalid client bootstrap: {error}");
                return request.respond(Response::empty(500));
            }
        }
    } else {
        raw_bytes
    };
    let mut response = Response::from_data(body);
    for (name, value) in [
        ("Content-Type", mime_type.as_str()),
        ("Cache-Control", "no-store"),
        ("X-Content-Type-Options", "nosniff"),
        ("X-Frame-Options", "DENY"),
        ("Referrer-Policy", "no-referrer"),
    ] {
        response.add_header(Header::from_bytes(name, value).expect("valid asset response header"));
    }
    if let Some(csp) = csp_header {
        response.add_header(
            Header::from_bytes("Content-Security-Policy", csp).expect("valid bundled CSP"),
        );
    }
    request.respond(response)
}

fn resolve_asset(
    sources: &[AssetSource],
    app: &AppHandle,
    paths: &HashSet<String>,
    path: &str,
) -> Option<(Vec<u8>, String, Option<String>)> {
    for source in sources {
        match source {
            AssetSource::Embedded => {
                if !paths.contains(path) {
                    continue;
                }
                if let Some(asset) = app.asset_resolver().get(path.to_owned()) {
                    return Some((asset.bytes, asset.mime_type, asset.csp_header));
                }
            }
            AssetSource::Directory(dir) => {
                if let Some(bytes) = read_directory_asset(dir, path) {
                    return Some((bytes, content_type_for_path(path).to_owned(), None));
                }
            }
        }
    }
    None
}

fn read_directory_asset(root: &Path, relative: &str) -> Option<Vec<u8>> {
    let candidate = root.join(relative);
    let meta = fs::symlink_metadata(&candidate).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let canonical_root = fs::canonicalize(root).ok()?;
    let canonical_file = fs::canonicalize(&candidate).ok()?;
    if !canonical_file.starts_with(&canonical_root) {
        return None;
    }
    fs::read(&canonical_file).ok()
}

fn content_type_for_path(path: &str) -> &'static str {
    let ext = Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase());
    match ext.as_deref() {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("webmanifest") => "application/manifest+json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("wasm") => "application/wasm",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn bootstrap(bytes: &[u8], endpoint: Option<&str>) -> DesktopResult<Vec<u8>> {
    let mut value: Value = serde_json::from_slice(bytes).map_err(|error| error.to_string())?;
    let object = value
        .as_object_mut()
        .ok_or("Expected a client bootstrap object.")?;
    match (object.get("mode").and_then(Value::as_str), endpoint) {
        (Some("remote"), Some(endpoint)) => {
            object.insert("apiBaseUrl".into(), endpoint.into());
        }
        (Some("remote" | "external"), None) => {}
        _ => return Err("Unexpected bundled client mode.".into()),
    }
    object.insert("connectionPickerUrl".into(), "../".into());
    serde_json::to_vec(&value).map_err(|error| error.to_string())
}
