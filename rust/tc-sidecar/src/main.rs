mod authenticode;
mod crdt;
mod crypto;
mod ed25519;
mod json;
mod os_hash;

use std::collections::BTreeMap;
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;

use crate::json::{canonical_json, parse_rpc_json_bytes, JsonValue};
use crate::os_hash::sha256_hex;

const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
const WORKER_THREADS: usize = 4;

fn spawn_parent_watchdog(parent_pid: u32) {
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        const PROCESS_SYNCHRONIZE: u32 = 0x0010_0000;
        const INFINITE: u32 = 0xFFFF_FFFF;

        #[link(name = "kernel32")]
        extern "system" {
            fn OpenProcess(
                dw_desired_access: u32,
                b_inherit_handle: i32,
                dw_process_id: u32,
            ) -> *mut c_void;
            fn WaitForSingleObject(h_handle: *mut c_void, dw_milliseconds: u32) -> u32;
            fn CloseHandle(h_object: *mut c_void) -> i32;
        }

        thread::spawn(move || {
            let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, parent_pid) };
            if handle.is_null() {
                std::process::exit(0);
            }
            unsafe {
                let _ = WaitForSingleObject(handle, INFINITE);
                let _ = CloseHandle(handle);
            }
            std::process::exit(0);
        });
    }

    #[cfg(unix)]
    {
        use std::time::Duration;
        #[link(name = "c")]
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
            fn getppid() -> i32;
        }
        thread::spawn(move || {
            let target = parent_pid as i32;
            loop {
                thread::sleep(Duration::from_millis(250));
                let ppid = unsafe { getppid() };
                let alive = unsafe { kill(target, 0) == 0 };
                if ppid == 1 || !alive {
                    std::process::exit(0);
                }
            }
        });
    }
}

struct RpcRequest {
    id: i64,
    method: String,
    params: JsonValue,
}

fn ok_response(id: i64, result: JsonValue) -> String {
    let mut m = BTreeMap::new();
    m.insert("id".to_string(), JsonValue::Int(id));
    m.insert("result".to_string(), result);
    canonical_json(&JsonValue::Object(m)).unwrap_or_else(|_| format!(r#"{{"id":{id},"result":null}}"#))
}

fn err_response(id: i64, code: i32, message: &str) -> String {
    let mut err_obj = BTreeMap::new();
    err_obj.insert("code".to_string(), JsonValue::Int(code as i64));
    err_obj.insert("message".to_string(), JsonValue::Str(message.to_string()));
    let mut m = BTreeMap::new();
    m.insert("id".to_string(), JsonValue::Int(id));
    m.insert("error".to_string(), JsonValue::Object(err_obj));
    canonical_json(&JsonValue::Object(m))
        .unwrap_or_else(|_| format!(r#"{{"id":{id},"error":{{"code":{code},"message":"RPC error"}}}}"#))
}

fn dispatch_request(req: &RpcRequest) -> String {
    let id = req.id;
    let outcome: Result<JsonValue, (i32, String)> = match req.method.as_str() {
        "kernel.ping" => {
            let mut info = BTreeMap::new();
            info.insert("status".to_string(), JsonValue::Str("ok".to_string()));
            info.insert(
                "version".to_string(),
                JsonValue::Str(env!("CARGO_PKG_VERSION").to_string()),
            );
            info.insert("pid".to_string(), JsonValue::Int(std::process::id() as i64));
            info.insert(
                "platform".to_string(),
                JsonValue::Str(std::env::consts::OS.to_string()),
            );
            info.insert(
                "arch".to_string(),
                JsonValue::Str(std::env::consts::ARCH.to_string()),
            );
            Ok(JsonValue::Object(info))
        }
        "security.verify_authenticode" => authenticode::handle_verify_authenticode(&req.params)
            .map_err(|msg| (-32001, msg)),
        "crypto.canonical_sha256" => canonical_json(&req.params)
            .map(|canonical| {
                let digest = sha256_hex(canonical.as_bytes());
                let mut m = BTreeMap::new();
                m.insert("canonical".to_string(), JsonValue::Str(canonical));
                m.insert("sha256".to_string(), JsonValue::Str(digest));
                JsonValue::Object(m)
            })
            .map_err(|msg| (-32602, msg)),
        "crypto.verify_records" => {
            crypto::handle_verify_records(&req.params).map_err(|msg| (-32602, msg))
        }
        "crdt.plan_delta" => crdt::handle_plan_delta(&req.params).map_err(|msg| (-32602, msg)),
        "crdt.reconcile_aliases" => {
            crdt::handle_reconcile_aliases(&req.params).map_err(|msg| (-32602, msg))
        }
        "kernel.shutdown" => {
            let mut m = BTreeMap::new();
            m.insert("stopping".to_string(), JsonValue::Bool(true));
            Ok(JsonValue::Object(m))
        }
        other => Err((-32601, format!("Unknown sidecar method: {other}"))),
    };

    match outcome {
        Ok(val) => ok_response(id, val),
        Err((code, msg)) => err_response(id, code, &msg),
    }
}

/// Best-effort extraction of integer `"id": <int>` from the first 256 bytes of a raw JSON-RPC frame
/// so parse / frame-size errors echo the caller's exact request ID instead of hanging on `id: 0`.
fn extract_request_id_hint(prefix: &[u8]) -> i64 {
    let head = &prefix[..prefix.len().min(256)];
    let needle = b"\"id\"";
    let Some(pos) = head.windows(needle.len()).position(|w| w == needle) else {
        return 0;
    };
    let mut i = pos + needle.len();
    while i < head.len() && matches!(head[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    if i >= head.len() || head[i] != b':' {
        return 0;
    }
    i += 1;
    while i < head.len() && matches!(head[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    let start = i;
    if i < head.len() && head[i] == b'-' {
        i += 1;
    }
    while i < head.len() && head[i].is_ascii_digit() {
        i += 1;
    }
    if i == start || (i == start + 1 && head[start] == b'-') {
        return 0;
    }
    std::str::from_utf8(&head[start..i])
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0)
}

fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    prefix_hint: &mut Vec<u8>,
) -> io::Result<Option<bool>> {
    buf.clear();
    prefix_hint.clear();
    let mut exceeded = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return if buf.is_empty() && !exceeded {
                Ok(None)
            } else {
                Ok(Some(!exceeded))
            };
        }
        if prefix_hint.len() < 256 {
            let take = (256 - prefix_hint.len()).min(available.len());
            prefix_hint.extend_from_slice(&available[..take]);
        }
        if let Some(newline_idx) = available.iter().position(|&b| b == b'\n') {
            if !exceeded {
                if buf.len() + newline_idx <= MAX_FRAME_BYTES {
                    buf.extend_from_slice(&available[..newline_idx]);
                } else {
                    exceeded = true;
                    buf.clear();
                }
            }
            reader.consume(newline_idx + 1);
            return Ok(Some(!exceeded));
        } else {
            let chunk_len = available.len();
            if !exceeded {
                if buf.len() + chunk_len <= MAX_FRAME_BYTES {
                    buf.extend_from_slice(available);
                } else {
                    exceeded = true;
                    buf.clear();
                }
            }
            reader.consume(chunk_len);
        }
    }
}

fn parse_parent_pid() -> Option<u32> {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--parent-pid" {
            if let Some(val) = args.next() {
                if let Ok(pid) = val.parse::<u32>() {
                    if pid > 0 {
                        return Some(pid);
                    }
                }
            }
        }
    }
    None
}

fn parse_rpc_frame(bytes: &[u8]) -> Result<RpcRequest, String> {
    let parsed = parse_rpc_json_bytes(bytes)?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| "JSON-RPC frame must be an object.".to_string())?;
    let id = obj
        .get("id")
        .and_then(JsonValue::as_i64)
        .ok_or_else(|| "Missing integer request id.".to_string())?;
    if id <= 0 {
        return Err("Request id must be a positive integer.".to_string());
    }
    let method = obj
        .get("method")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "Missing string method.".to_string())?
        .to_string();
    let params = obj.get("params").cloned().unwrap_or(JsonValue::Null);
    Ok(RpcRequest { id, method, params })
}

fn write_line(line: &str, out: &Arc<Mutex<BufWriter<io::Stdout>>>) {
    if let Ok(mut guard) = out.lock() {
        let _ = guard.write_all(line.as_bytes());
        let _ = guard.write_all(b"\n");
        let _ = guard.flush();
    }
}

fn main() {
    if std::env::args().any(|a| a == "--version") {
        println!("tc-sidecar {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    if let Some(parent_pid) = parse_parent_pid() {
        spawn_parent_watchdog(parent_pid);
    }

    let stdout = Arc::new(Mutex::new(BufWriter::new(io::stdout())));
    let (tx, rx) = mpsc::sync_channel::<RpcRequest>(128);
    let shared_rx = Arc::new(Mutex::new(rx));
    let mut workers = Vec::with_capacity(WORKER_THREADS);

    for _ in 0..WORKER_THREADS {
        let rx_clone = Arc::clone(&shared_rx);
        let out_clone = Arc::clone(&stdout);
        workers.push(thread::spawn(move || loop {
            let next_req = {
                let Ok(lock) = rx_clone.lock() else { break };
                lock.recv()
            };
            let Ok(req) = next_req else { break };
            let is_shutdown = req.method == "kernel.shutdown";
            let resp = dispatch_request(&req);
            write_line(&resp, &out_clone);
            if is_shutdown {
                std::process::exit(0);
            }
        }));
    }

    let mut reader = BufReader::new(io::stdin());
    let mut line_buf = Vec::with_capacity(4096);
    let mut prefix_hint = Vec::with_capacity(256);

    while let Ok(Some(within_limit)) = read_bounded_line(&mut reader, &mut line_buf, &mut prefix_hint) {
        if !within_limit {
            let id_hint = extract_request_id_hint(&prefix_hint);
            write_line(
                &err_response(id_hint, -32600, "Sidecar request frame exceeds 4 MiB limit."),
                &stdout,
            );
            continue;
        }
        if line_buf.last() == Some(&b'\r') {
            line_buf.pop();
        }
        if line_buf.is_empty() {
            continue;
        }
        match parse_rpc_frame(&line_buf) {
            Ok(req) => {
                if tx.send(req).is_err() {
                    break;
                }
            }
            Err(msg) => {
                let id_hint = extract_request_id_hint(&line_buf);
                write_line(&err_response(id_hint, -32700, &msg), &stdout);
            }
        }
    }

    drop(tx);
    for w in workers {
        let _ = w.join();
    }
}
