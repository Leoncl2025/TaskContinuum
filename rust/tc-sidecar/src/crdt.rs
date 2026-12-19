use std::cmp::Reverse;
use std::collections::{BinaryHeap, BTreeMap, HashMap, HashSet};

use crate::crypto::verify_ed25519_base64;
use crate::json::{canonical_json, JsonValue};

#[derive(Debug, Clone)]
pub struct DagNodeSummary {
    pub operation_id: String,
    pub parents: Vec<String>,
    pub created_at: String,
}

pub fn handle_plan_delta(params: &JsonValue) -> Result<JsonValue, String> {
    let obj = params
        .as_object()
        .ok_or_else(|| "Expected object params for crdt.plan_delta.".to_string())?;
    let raw_nodes = obj
        .get("nodes")
        .and_then(JsonValue::as_array)
        .ok_or_else(|| "Missing nodes array.".to_string())?;
    let mut nodes = Vec::with_capacity(raw_nodes.len());
    for item in raw_nodes {
        let item_obj = item
            .as_object()
            .ok_or_else(|| "DAG node must be an object.".to_string())?;
        let operation_id = item_obj
            .get("operation_id")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "Missing node.operation_id.".to_string())?
            .to_string();
        let created_at = item_obj
            .get("created_at")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "Missing node.created_at.".to_string())?
            .to_string();
        let parents_arr = item_obj
            .get("parents")
            .and_then(JsonValue::as_array)
            .ok_or_else(|| "Missing node.parents.".to_string())?;
        let mut parents = Vec::with_capacity(parents_arr.len());
        for p in parents_arr {
            parents.push(
                p.as_str()
                    .ok_or_else(|| "Parent ID must be string.".to_string())?
                    .to_string(),
            );
        }
        nodes.push(DagNodeSummary {
            operation_id,
            parents,
            created_at,
        });
    }

    let mut peer_known = Vec::new();
    if let Some(arr) = obj.get("peer_known_ids").and_then(JsonValue::as_array) {
        for p in arr {
            if let Some(s) = p.as_str() {
                peer_known.push(s.to_string());
            }
        }
    }

    let max_batch = obj
        .get("max_batch")
        .and_then(JsonValue::as_u64)
        .unwrap_or(256) as usize;

    let (delta_ids, has_more, total_missing) = plan_causal_delta(&nodes, &peer_known, max_batch);
    let mut out = BTreeMap::new();
    out.insert(
        "delta_ids".to_string(),
        JsonValue::Array(delta_ids.into_iter().map(JsonValue::Str).collect()),
    );
    out.insert("has_more".to_string(), JsonValue::Bool(has_more));
    out.insert(
        "total_missing".to_string(),
        JsonValue::Int(total_missing as i64),
    );
    Ok(JsonValue::Object(out))
}

/// Computes a causal-closure-safe topological delta batch for anti-entropy sync.
pub fn plan_causal_delta(
    nodes: &[DagNodeSummary],
    peer_known_ids: &[String],
    max_batch: usize,
) -> (Vec<String>, bool, usize) {
    let max_batch = max_batch.clamp(1, 2048);
    let known: HashSet<&str> = peer_known_ids.iter().map(String::as_str).collect();

    let mut by_id: HashMap<&str, &DagNodeSummary> = HashMap::with_capacity(nodes.len());
    for node in nodes {
        by_id.insert(node.operation_id.as_str(), node);
    }

    let mut missing: HashSet<&str> = HashSet::new();
    for &id in by_id.keys() {
        if !known.contains(id) {
            missing.insert(id);
        }
    }

    if missing.is_empty() {
        return (Vec::new(), false, 0);
    }

    let mut in_degree: HashMap<&str, usize> = HashMap::with_capacity(missing.len());
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();

    for &id in &missing {
        let node = by_id[id];
        let mut unresolved = 0usize;
        let mut dangling = false;
        for parent in &node.parents {
            let p = parent.as_str();
            if known.contains(p) {
                continue;
            }
            if missing.contains(p) {
                unresolved += 1;
                children.entry(p).or_default().push(id);
            } else {
                dangling = true;
                break;
            }
        }
        if !dangling {
            in_degree.insert(id, unresolved);
        }
    }

    let mut ready: BinaryHeap<Reverse<(&str, &str)>> = BinaryHeap::new();
    for (&id, &deg) in &in_degree {
        if deg == 0 {
            ready.push(Reverse((by_id[id].created_at.as_str(), id)));
        }
    }

    let mut delta_ids = Vec::with_capacity(max_batch.min(in_degree.len()));
    let mut emitted = 0usize;

    while let Some(Reverse((_, id))) = ready.pop() {
        if delta_ids.len() < max_batch {
            delta_ids.push(id.to_string());
        }
        emitted += 1;
        if let Some(kids) = children.get(id) {
            for &kid in kids {
                if let Some(deg) = in_degree.get_mut(kid) {
                    *deg -= 1;
                    if *deg == 0 {
                        ready.push(Reverse((by_id[kid].created_at.as_str(), kid)));
                    }
                }
            }
        }
    }

    let has_more = emitted > delta_ids.len();
    (delta_ids, has_more, emitted)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedMeshAlias {
    pub device_id: String,
    pub alias: Option<String>,
    pub version: i64,
    pub updated_at: String,
    pub actor_id: String,
    pub actor_public_key: String,
    pub signature: String,
}

impl SignedMeshAlias {
    fn from_json(v: &JsonValue) -> Result<Self, String> {
        let obj = v
            .as_object()
            .ok_or_else(|| "Alias entry must be an object.".to_string())?;
        let device_id = obj
            .get("deviceId")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "Missing deviceId.".to_string())?
            .to_string();
        let alias = match obj.get("alias") {
            Some(JsonValue::Null) | None => None,
            Some(JsonValue::Str(s)) => Some(s.clone()),
            _ => return Err("Invalid alias field.".to_string()),
        };
        let version = obj
            .get("version")
            .and_then(JsonValue::as_i64)
            .ok_or_else(|| "Missing integer version.".to_string())?;
        let updated_at = obj
            .get("updatedAt")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "Missing updatedAt.".to_string())?
            .to_string();
        let actor_id = obj
            .get("actorId")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "Missing actorId.".to_string())?
            .to_string();
        let actor_public_key = obj
            .get("actorPublicKey")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "Missing actorPublicKey.".to_string())?
            .to_string();
        let signature = obj
            .get("signature")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "Missing signature.".to_string())?
            .to_string();
        Ok(Self {
            device_id,
            alias,
            version,
            updated_at,
            actor_id,
            actor_public_key,
            signature,
        })
    }

    fn to_json(&self) -> JsonValue {
        let mut m = BTreeMap::new();
        m.insert("deviceId".to_string(), JsonValue::Str(self.device_id.clone()));
        m.insert(
            "alias".to_string(),
            match &self.alias {
                Some(s) => JsonValue::Str(s.clone()),
                None => JsonValue::Null,
            },
        );
        m.insert("version".to_string(), JsonValue::Int(self.version));
        m.insert("updatedAt".to_string(), JsonValue::Str(self.updated_at.clone()));
        m.insert("actorId".to_string(), JsonValue::Str(self.actor_id.clone()));
        m.insert(
            "actorPublicKey".to_string(),
            JsonValue::Str(self.actor_public_key.clone()),
        );
        m.insert("signature".to_string(), JsonValue::Str(self.signature.clone()));
        JsonValue::Object(m)
    }
}

const MAX_ALIAS_VERSION: i64 = 1_000_000_000;

pub fn verify_signed_alias(
    entry: &SignedMeshAlias,
    blocked: &HashSet<&str>,
    pinned_keys: &HashMap<String, String>,
) -> Result<(), String> {
    if entry.version <= 0 || entry.version > MAX_ALIAS_VERSION {
        return Err("Invalid alias Lamport version.".to_string());
    }
    if entry.device_id.is_empty() || entry.actor_id.is_empty() || entry.updated_at.is_empty() {
        return Err("Missing alias identity fields.".to_string());
    }
    if blocked.contains(entry.actor_id.as_str()) {
        return Err("Alias signer is locally revoked.".to_string());
    }
    let Some(pinned) = pinned_keys.get(&entry.actor_id) else {
        return Err("Alias signer is not a pinned mesh peer.".to_string());
    };
    if pinned != &entry.actor_public_key {
        return Err("Alias signer public key does not match local pin.".to_string());
    }
    if let Some(ref text) = entry.alias {
        let trimmed = text.trim();
        if trimmed.is_empty() || trimmed != text || text.encode_utf16().count() > 64 {
            return Err("Alias text must be trimmed, non-empty, and <= 64 UTF-16 code units.".to_string());
        }
        if text.chars().any(|c| c.is_control() || c == '\u{2028}' || c == '\u{2029}') {
            return Err("Alias contains invalid control characters.".to_string());
        }
    }

    let mut body = BTreeMap::new();
    body.insert("actorId".to_string(), JsonValue::Str(entry.actor_id.clone()));
    body.insert(
        "alias".to_string(),
        match &entry.alias {
            Some(s) => JsonValue::Str(s.clone()),
            None => JsonValue::Null,
        },
    );
    body.insert("deviceId".to_string(), JsonValue::Str(entry.device_id.clone()));
    body.insert("updatedAt".to_string(), JsonValue::Str(entry.updated_at.clone()));
    body.insert("version".to_string(), JsonValue::Int(entry.version));

    let canonical = canonical_json(&JsonValue::Object(body))?;
    let mut signing_bytes = b"TaskCon.MeshAlias.v1\n".to_vec();
    signing_bytes.extend_from_slice(canonical.as_bytes());
    verify_ed25519_base64(&entry.actor_public_key, &signing_bytes, &entry.signature)
}

fn alias_order_key(a: &SignedMeshAlias) -> (i64, &str, &str, &str) {
    (
        a.version,
        a.updated_at.as_str(),
        a.actor_id.as_str(),
        a.signature.as_str(),
    )
}

pub fn handle_reconcile_aliases(params: &JsonValue) -> Result<JsonValue, String> {
    let obj = params
        .as_object()
        .ok_or_else(|| "Expected object params for crdt.reconcile_aliases.".to_string())?;

    let mut blocked_set = HashSet::new();
    let mut blocked_vec = Vec::new();
    if let Some(arr) = obj.get("blockedActors").and_then(JsonValue::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                blocked_vec.push(s.to_string());
            }
        }
    }
    for s in &blocked_vec {
        blocked_set.insert(s.as_str());
    }

    let mut pinned_keys = HashMap::new();
    if let Some(pk_obj) = obj.get("pinnedKeys").and_then(JsonValue::as_object) {
        for (k, v) in pk_obj {
            if let Some(s) = v.as_str() {
                pinned_keys.insert(k.clone(), s.to_string());
            }
        }
    }

    let mut local_parsed: BTreeMap<String, SignedMeshAlias> = BTreeMap::new();
    if let Some(local_obj) = obj.get("local").and_then(JsonValue::as_object) {
        for (k, v) in local_obj {
            if let Ok(parsed) = SignedMeshAlias::from_json(v) {
                if &parsed.device_id == k
                    && verify_signed_alias(&parsed, &blocked_set, &pinned_keys).is_ok()
                {
                    local_parsed.insert(k.clone(), parsed);
                }
            }
        }
    }

    let mut merged = local_parsed.clone();
    if let Some(inc_obj) = obj.get("incoming").and_then(JsonValue::as_object) {
        for (k, v) in inc_obj {
            if let Ok(candidate) = SignedMeshAlias::from_json(v) {
                if &candidate.device_id != k {
                    continue;
                }
                if verify_signed_alias(&candidate, &blocked_set, &pinned_keys).is_err() {
                    continue;
                }
                match merged.get(k) {
                    Some(cur) if alias_order_key(cur) >= alias_order_key(&candidate) => {}
                    _ => {
                        merged.insert(k.clone(), candidate);
                    }
                }
            }
        }
    }

    let changed = merged != local_parsed;
    let mut entries_json = BTreeMap::new();
    let mut active_json = BTreeMap::new();
    for (k, entry) in &merged {
        entries_json.insert(k.clone(), entry.to_json());
        if let Some(ref alias) = entry.alias {
            active_json.insert(k.clone(), JsonValue::Str(alias.clone()));
        }
    }

    let mut out = BTreeMap::new();
    out.insert("entries".to_string(), JsonValue::Object(entries_json));
    out.insert("activeAliases".to_string(), JsonValue::Object(active_json));
    out.insert("changed".to_string(), JsonValue::Bool(changed));
    Ok(JsonValue::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_delta_maintains_strict_topological_parent_order_over_600_nodes() {
        let mut nodes = Vec::new();
        for i in 0..600 {
            nodes.push(DagNodeSummary {
                operation_id: format!("op-{i:04}"),
                parents: if i == 0 {
                    vec![]
                } else {
                    vec![format!("op-{:04}", i - 1)]
                },
                created_at: format!("2026-12-19T00:{:02}:{:02}Z", (i / 60) % 60, i % 60),
            });
        }
        nodes.reverse();

        let (b1, more1, total1) = plan_causal_delta(&nodes, &[], 250);
        assert_eq!(total1, 600);
        assert_eq!(b1.len(), 250);
        assert!(more1);
        assert_eq!(b1[0], "op-0000");
        assert_eq!(b1[249], "op-0249");

        let (b2, more2, _) = plan_causal_delta(&nodes, &b1, 250);
        assert_eq!(b2.len(), 250);
        assert!(more2);
        assert_eq!(b2[0], "op-0250");
        assert_eq!(b2[249], "op-0499");

        let mut known = b1;
        known.extend(b2);
        let (b3, more3, _) = plan_causal_delta(&nodes, &known, 250);
        assert_eq!(b3.len(), 100);
        assert!(!more3);
        assert_eq!(b3[99], "op-0599");
    }
}
