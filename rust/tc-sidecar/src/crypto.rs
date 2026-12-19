use std::collections::{BTreeMap, HashMap};

use crate::ed25519::verify_ed25519_strict;
use crate::json::{canonical_json, JsonValue};
use crate::os_hash::{base64_decode_strict, base64_encode, sha256, sha256_hex};

const MAX_RECORD_BYTES: usize = 32 * 1024;
const OPENSSH_ED25519_PREFIX: [u8; 19] = [
    0x00, 0x00, 0x00, 0x0b, b's', b's', b'h', b'-', b'e', b'd', b'2', b'5', b'5', b'1', b'9',
    0x00, 0x00, 0x00, 0x20,
];

/// Parses an OpenSSH `ssh-ed25519 <base64>` public key into `(raw_32_bytes, SHA256_fingerprint)`.
pub fn parse_openssh_ed25519(ssh_pub: &str) -> Result<([u8; 32], String), String> {
    if ssh_pub.len() > 100 {
        return Err("SSH public key exceeds 100-byte limit.".to_string());
    }
    let encoded = ssh_pub
        .strip_prefix("ssh-ed25519 ")
        .ok_or_else(|| "Expected ssh-ed25519 prefix.".to_string())?;
    if encoded.contains(char::is_whitespace) {
        return Err("Unexpected trailing whitespace in SSH public key.".to_string());
    }
    let blob = base64_decode_strict(encoded)?;
    if blob.len() != 51 || base64_encode(&blob, true) != encoded {
        return Err("Non-canonical OpenSSH Ed25519 key blob.".to_string());
    }
    if blob[..19] != OPENSSH_ED25519_PREFIX {
        return Err("Malformed OpenSSH Ed25519 header.".to_string());
    }
    let raw_key: [u8; 32] = blob[19..51]
        .try_into()
        .map_err(|_| "Invalid Ed25519 key slice.".to_string())?;
    let fp = format!("SHA256:{}", base64_encode(&sha256(&blob), false));
    Ok((raw_key, fp))
}

pub fn verify_ed25519_base64(
    ssh_public_key: &str,
    message: &[u8],
    signature_b64: &str,
) -> Result<(), String> {
    if signature_b64.len() != 88 {
        return Err("Invalid Ed25519 signature length.".to_string());
    }
    let sig_bytes = base64_decode_strict(signature_b64)?;
    if sig_bytes.len() != 64 || base64_encode(&sig_bytes, true) != signature_b64 {
        return Err("Non-canonical Ed25519 signature encoding.".to_string());
    }
    let (pub_bytes, _) = parse_openssh_ed25519(ssh_public_key)?;
    let sig_arr: [u8; 64] = sig_bytes
        .try_into()
        .map_err(|_| "Invalid signature length.".to_string())?;
    verify_ed25519_strict(&pub_bytes, message, &sig_arr)
}

pub fn handle_verify_records(params: &JsonValue) -> Result<JsonValue, String> {
    let obj = params
        .as_object()
        .ok_or_else(|| "Expected object params for crypto.verify_records.".to_string())?;
    let workspace_id = obj
        .get("workspace_id")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "Missing workspace_id.".to_string())?;
    let records = obj
        .get("records")
        .and_then(JsonValue::as_array)
        .ok_or_else(|| "Missing records array.".to_string())?;
    let allow_self_signed = obj
        .get("allow_self_signed_device_publish")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);

    let mut trusted_keys = HashMap::new();
    if let Some(tk_obj) = obj.get("trusted_keys").and_then(JsonValue::as_object) {
        for (k, v) in tk_obj {
            if let Some(s) = v.as_str() {
                trusted_keys.insert(k.clone(), s.to_string());
            }
        }
    }

    let mut valid_ids = Vec::with_capacity(records.len());
    let mut rejected = Vec::new();

    for rec in records {
        let op_hint = rec
            .get("operationId")
            .and_then(JsonValue::as_str)
            .map(ToOwned::to_owned);
        match verify_single_record(rec, workspace_id, &trusted_keys, allow_self_signed) {
            Ok(op_id) => valid_ids.push(JsonValue::Str(op_id)),
            Err((code, reason)) => {
                let mut err_obj = BTreeMap::new();
                if let Some(op) = op_hint {
                    err_obj.insert("operation_id".to_string(), JsonValue::Str(op));
                }
                err_obj.insert("code".to_string(), JsonValue::Str(code));
                err_obj.insert("reason".to_string(), JsonValue::Str(reason));
                rejected.push(JsonValue::Object(err_obj));
            }
        }
    }

    let mut out = BTreeMap::new();
    out.insert("valid_operation_ids".to_string(), JsonValue::Array(valid_ids));
    out.insert("rejected".to_string(), JsonValue::Array(rejected));
    Ok(JsonValue::Object(out))
}

fn verify_single_record(
    record: &JsonValue,
    expected_workspace_id: &str,
    trusted_keys: &HashMap<String, String>,
    allow_self_signed_device: bool,
) -> Result<String, (String, String)> {
    let encoded_full = canonical_json(record).map_err(|e| ("invalid-json".to_string(), e))?;
    if encoded_full.len() > MAX_RECORD_BYTES {
        return Err((
            "resource-limit".to_string(),
            "Record exceeds 32 KiB limit.".to_string(),
        ));
    }
    let obj = record
        .as_object()
        .ok_or_else(|| ("invalid-record".to_string(), "Record must be an object.".to_string()))?;
    if obj.len() != 10 {
        return Err((
            "invalid-record".to_string(),
            "Record must contain exact 10 top-level fields.".to_string(),
        ));
    }

    let ws_id = obj
        .get("workspaceId")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| ("invalid-record".to_string(), "Missing workspaceId.".to_string()))?;
    if ws_id != expected_workspace_id {
        return Err((
            "workspace-mismatch".to_string(),
            "Record belongs to another workspace.".to_string(),
        ));
    }

    let operation_id = obj
        .get("operationId")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| ("invalid-record".to_string(), "Missing operationId.".to_string()))?;

    let sig_val = obj
        .get("signature")
        .ok_or_else(|| ("invalid-record".to_string(), "Missing signature.".to_string()))?;
    let sig_obj = sig_val
        .as_object()
        .ok_or_else(|| ("invalid-signature".to_string(), "Invalid signature.".to_string()))?;
    if sig_obj.get("algorithm").and_then(JsonValue::as_str) != Some("ed25519") {
        return Err((
            "invalid-signature".to_string(),
            "Unsupported signature algorithm.".to_string(),
        ));
    }
    let sig_b64 = sig_obj
        .get("value")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| ("invalid-signature".to_string(), "Missing signature value.".to_string()))?;

    let mut body_map = BTreeMap::new();
    for field in [
        "schemaVersion",
        "kind",
        "workspaceId",
        "nonce",
        "actor",
        "parents",
        "createdAt",
        "payload",
    ] {
        let v = obj.get(field).ok_or_else(|| {
            (
                "invalid-record".to_string(),
                format!("Missing required field {field}."),
            )
        })?;
        body_map.insert(field.to_string(), v.clone());
    }

    let mut unsigned_map = body_map.clone();
    unsigned_map.insert("signature".to_string(), sig_val.clone());
    let unsigned_canonical =
        canonical_json(&JsonValue::Object(unsigned_map)).map_err(|e| ("invalid-json".to_string(), e))?;
    if sha256_hex(unsigned_canonical.as_bytes()) != operation_id {
        return Err((
            "hash-mismatch".to_string(),
            "Record operationId does not match content hash.".to_string(),
        ));
    }

    let actor = obj
        .get("actor")
        .and_then(JsonValue::as_object)
        .ok_or_else(|| ("invalid-record".to_string(), "Invalid actor.".to_string()))?;
    let actor_device_id = actor
        .get("deviceId")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| ("invalid-record".to_string(), "Missing actor.deviceId.".to_string()))?;
    let actor_key_id = actor
        .get("keyId")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| ("invalid-record".to_string(), "Missing actor.keyId.".to_string()))?;

    let kind_str = obj
        .get("kind")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| ("invalid-record".to_string(), "Missing kind.".to_string()))?;
    let payload_obj = obj
        .get("payload")
        .and_then(JsonValue::as_object)
        .ok_or_else(|| ("invalid-record".to_string(), "Missing payload object.".to_string()))?;

    // Enforce actor-to-payload ownership invariants matching `records.ts::verifyRecord`:
    match kind_str {
        "device" => {
            if payload_obj.get("deviceId").and_then(JsonValue::as_str) != Some(actor_device_id) {
                return Err((
                    "wrong-actor".to_string(),
                    "Device record must be signed by its own deviceId.".to_string(),
                ));
            }
        }
        "invitation" => {
            if payload_obj.get("issuerId").and_then(JsonValue::as_str) != Some(actor_device_id) {
                return Err((
                    "wrong-actor".to_string(),
                    "Invitation record must be signed by its issuerId.".to_string(),
                ));
            }
        }
        "setting"
            if payload_obj.get("scope").and_then(JsonValue::as_str) == Some("device")
                && payload_obj.get("deviceId").and_then(JsonValue::as_str) != Some(actor_device_id) =>
        {
            return Err((
                "wrong-actor".to_string(),
                "Device-scoped setting must be signed by its own deviceId.".to_string(),
            ));
        }
        _ => {}
    }

    let composite = format!("{actor_device_id}:{actor_key_id}");
    let mut candidate_pub = trusted_keys
        .get(&composite)
        .or_else(|| trusted_keys.get(actor_device_id))
        .cloned();

    if candidate_pub.is_none()
        && allow_self_signed_device
        && obj.get("kind").and_then(JsonValue::as_str) == Some("device")
    {
        if let Some(payload) = obj.get("payload").and_then(JsonValue::as_object) {
            if payload.get("action").and_then(JsonValue::as_str) == Some("publish")
                && payload.get("deviceId").and_then(JsonValue::as_str) == Some(actor_device_id)
            {
                candidate_pub = payload
                    .get("identity")
                    .and_then(JsonValue::as_object)
                    .and_then(|id| id.get("clientPublicKey"))
                    .and_then(JsonValue::as_str)
                    .map(ToOwned::to_owned);
            }
        }
    }

    let public_key = candidate_pub.ok_or_else(|| {
        (
            "untrusted-actor".to_string(),
            "No trusted public key for record actor.".to_string(),
        )
    })?;

    let (_, fp) = parse_openssh_ed25519(&public_key)
        .map_err(|e| ("invalid-key".to_string(), e))?;
    if fp != actor_key_id {
        return Err((
            "key-mismatch".to_string(),
            "Actor keyId does not match public key fingerprint.".to_string(),
        ));
    }

    let body_canonical =
        canonical_json(&JsonValue::Object(body_map)).map_err(|e| ("invalid-json".to_string(), e))?;
    let mut signing_bytes = b"TaskCon.RemoteConfig.v1\n".to_vec();
    signing_bytes.extend_from_slice(body_canonical.as_bytes());
    verify_ed25519_base64(&public_key, &signing_bytes, sig_b64)
        .map_err(|e| ("invalid-signature".to_string(), e))?;

    Ok(operation_id.to_string())
}
