use std::collections::BTreeMap;
use std::fmt::Write as _;

const MAX_NODES: usize = 200_000;
const MAX_DEPTH: usize = 24;
const MAX_RPC_NODES: usize = 2_000_000;
const MAX_RPC_DEPTH: usize = 48;
pub const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;
pub const MIN_SAFE_INT: i64 = -9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsonValue {
    Null,
    Bool(bool),
    Int(i64),
    Str(String),
    Array(Vec<JsonValue>),
    Object(BTreeMap<String, JsonValue>),
}

impl JsonValue {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            JsonValue::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            JsonValue::Int(n) => Some(*n),
            _ => None,
        }
    }

    pub fn as_u64(&self) -> Option<u64> {
        match self {
            JsonValue::Int(n) if *n >= 0 => Some(*n as u64),
            _ => None,
        }
    }

    #[allow(dead_code)]
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            JsonValue::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[JsonValue]> {
        match self {
            JsonValue::Array(a) => Some(a.as_slice()),
            _ => None,
        }
    }

    pub fn as_object(&self) -> Option<&BTreeMap<String, JsonValue>> {
        match self {
            JsonValue::Object(m) => Some(m),
            _ => None,
        }
    }

    pub fn get(&self, key: &str) -> Option<&JsonValue> {
        self.as_object()?.get(key)
    }
}

struct Parser<'a> {
    bytes: &'a [u8],
    pos: usize,
    nodes: usize,
    max_nodes: usize,
    max_depth: usize,
}

impl<'a> Parser<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn next_byte(&mut self) -> Result<u8, String> {
        let b = self
            .bytes
            .get(self.pos)
            .copied()
            .ok_or_else(|| "Unexpected end of JSON input.".to_string())?;
        self.pos += 1;
        Ok(b)
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.pos + 4 > self.bytes.len() {
            return Err("Incomplete \\uXXXX escape in JSON string.".to_string());
        }
        let mut val: u16 = 0;
        for _ in 0..4 {
            let b = self.bytes[self.pos];
            self.pos += 1;
            let digit = match b {
                b'0'..=b'9' => (b - b'0') as u16,
                b'a'..=b'f' => (b - b'a' + 10) as u16,
                b'A'..=b'F' => (b - b'A' + 10) as u16,
                _ => return Err("Invalid hex digit in \\uXXXX escape.".to_string()),
            };
            val = (val << 4) | digit;
        }
        Ok(val)
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if self.next_byte()? != b'"' {
            return Err("Expected '\"' at start of JSON string.".to_string());
        }
        let mut out = String::new();
        loop {
            let start = self.pos;
            while self.pos < self.bytes.len() {
                let b = self.bytes[self.pos];
                if b == b'"' || b == b'\\' || b < 0x20 {
                    break;
                }
                self.pos += 1;
            }
            if self.pos > start {
                let slice = std::str::from_utf8(&self.bytes[start..self.pos])
                    .map_err(|_| "Invalid UTF-8 in JSON string.".to_string())?;
                out.push_str(slice);
            }
            let b = self.next_byte()?;
            match b {
                b'"' => return Ok(out),
                b'\\' => {
                    let esc = self.next_byte()?;
                    match esc {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\x08'),
                        b'f' => out.push('\x0c'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let code = self.parse_hex4()?;
                            if (0xD800..=0xDBFF).contains(&code) {
                                // High surrogate must be followed by \uDC00..\uDFFF
                                if self.pos + 2 > self.bytes.len()
                                    || self.bytes[self.pos] != b'\\'
                                    || self.bytes[self.pos + 1] != b'u'
                                {
                                    return Err("Unpaired high Unicode surrogate.".to_string());
                                }
                                self.pos += 2;
                                let low = self.parse_hex4()?;
                                if !(0xDC00..=0xDFFF).contains(&low) {
                                    return Err("Invalid low Unicode surrogate.".to_string());
                                }
                                let scalar = 0x10000
                                    + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                let ch = char::from_u32(scalar)
                                    .ok_or_else(|| "Invalid Unicode scalar.".to_string())?;
                                out.push(ch);
                            } else if (0xDC00..=0xDFFF).contains(&code) {
                                return Err("Unpaired low Unicode surrogate.".to_string());
                            } else {
                                let ch = char::from_u32(code as u32)
                                    .ok_or_else(|| "Invalid Unicode code point.".to_string())?;
                                out.push(ch);
                            }
                        }
                        _ => return Err("Invalid escape sequence in JSON string.".to_string()),
                    }
                }
                _ => return Err("Unescaped control character in JSON string.".to_string()),
            }
        }
    }

    fn parse_number(&mut self) -> Result<JsonValue, String> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => {
                self.pos += 1;
                if matches!(self.peek(), Some(b'0'..=b'9')) {
                    return Err("Leading zeros are not allowed in JSON numbers.".to_string());
                }
            }
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err("Invalid JSON number.".to_string()),
        }
        if matches!(self.peek(), Some(b'.' | b'e' | b'E')) {
            return Err("Floating-point numbers are not supported; safe integers only.".to_string());
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| "Invalid number bytes.".to_string())?;
        let val = s
            .parse::<i64>()
            .map_err(|_| "Integer out of range.".to_string())?;
        if !(MIN_SAFE_INT..=MAX_SAFE_INT).contains(&val) {
            return Err("Integer exceeds IEEE-754 safe integer range.".to_string());
        }
        Ok(JsonValue::Int(val))
    }

    fn parse_value(&mut self, depth: usize) -> Result<JsonValue, String> {
        self.nodes += 1;
        if self.nodes > self.max_nodes || depth > self.max_depth {
            return Err("JSON exceeds structural depth or node limit.".to_string());
        }
        self.skip_ws();
        let b = self
            .peek()
            .ok_or_else(|| "Unexpected end of JSON.".to_string())?;
        match b {
            b'n' => {
                if self.bytes.get(self.pos..self.pos + 4) == Some(b"null") {
                    self.pos += 4;
                    Ok(JsonValue::Null)
                } else {
                    Err("Invalid literal (expected null).".to_string())
                }
            }
            b't' => {
                if self.bytes.get(self.pos..self.pos + 4) == Some(b"true") {
                    self.pos += 4;
                    Ok(JsonValue::Bool(true))
                } else {
                    Err("Invalid literal (expected true).".to_string())
                }
            }
            b'f' => {
                if self.bytes.get(self.pos..self.pos + 5) == Some(b"false") {
                    self.pos += 5;
                    Ok(JsonValue::Bool(false))
                } else {
                    Err("Invalid literal (expected false).".to_string())
                }
            }
            b'"' => Ok(JsonValue::Str(self.parse_string()?)),
            b'-' | b'0'..=b'9' => self.parse_number(),
            b'[' => {
                self.pos += 1;
                self.skip_ws();
                let mut items = Vec::new();
                if self.peek() == Some(b']') {
                    self.pos += 1;
                    return Ok(JsonValue::Array(items));
                }
                loop {
                    items.push(self.parse_value(depth + 1)?);
                    self.skip_ws();
                    match self.next_byte()? {
                        b',' => continue,
                        b']' => return Ok(JsonValue::Array(items)),
                        _ => return Err("Expected ',' or ']' in JSON array.".to_string()),
                    }
                }
            }
            b'{' => {
                self.pos += 1;
                self.skip_ws();
                let mut map = BTreeMap::new();
                if self.peek() == Some(b'}') {
                    self.pos += 1;
                    return Ok(JsonValue::Object(map));
                }
                loop {
                    self.skip_ws();
                    self.nodes += 1;
                    if self.nodes > self.max_nodes || depth + 1 > self.max_depth {
                        return Err("JSON exceeds structural depth or node limit.".to_string());
                    }
                    let key = self.parse_string()?;
                    self.skip_ws();
                    if self.next_byte()? != b':' {
                        return Err("Expected ':' after object key.".to_string());
                    }
                    let val = self.parse_value(depth + 1)?;
                    map.insert(key, val);
                    self.skip_ws();
                    match self.next_byte()? {
                        b',' => continue,
                        b'}' => return Ok(JsonValue::Object(map)),
                        _ => return Err("Expected ',' or '}' in JSON object.".to_string()),
                    }
                }
            }
            _ => Err("Unexpected token in JSON.".to_string()),
        }
    }
}

pub fn parse_json_bytes_with_limits(
    bytes: &[u8],
    max_nodes: usize,
    max_depth: usize,
) -> Result<JsonValue, String> {
    let mut parser = Parser {
        bytes,
        pos: 0,
        nodes: 0,
        max_nodes,
        max_depth,
    };
    let val = parser.parse_value(0)?;
    parser.skip_ws();
    if parser.pos != bytes.len() {
        return Err("Trailing characters after JSON value.".to_string());
    }
    Ok(val)
}

#[allow(dead_code)]
pub fn parse_json_bytes(bytes: &[u8]) -> Result<JsonValue, String> {
    parse_json_bytes_with_limits(bytes, MAX_NODES, MAX_DEPTH)
}

pub fn parse_rpc_json_bytes(bytes: &[u8]) -> Result<JsonValue, String> {
    parse_json_bytes_with_limits(bytes, MAX_RPC_NODES, MAX_RPC_DEPTH)
}

#[allow(dead_code)]
pub fn parse_json_str(s: &str) -> Result<JsonValue, String> {
    parse_json_bytes(s.as_bytes())
}

pub fn encode_js_string(s: &str, out: &mut String) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Deterministic RFC 8785 subset canonical JSON matching `records.ts::canonicalJson` byte-for-byte.
pub fn canonical_json(value: &JsonValue) -> Result<String, String> {
    let mut out = String::with_capacity(256);
    let mut nodes = 0usize;
    encode_canonical(value, 0, &mut nodes, &mut out)?;
    Ok(out)
}

fn encode_canonical(
    item: &JsonValue,
    depth: usize,
    nodes: &mut usize,
    out: &mut String,
) -> Result<(), String> {
    *nodes += 1;
    if *nodes > MAX_NODES || depth > MAX_DEPTH {
        return Err("Canonical JSON exceeds structural limit.".to_string());
    }
    match item {
        JsonValue::Null => out.push_str("null"),
        JsonValue::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        JsonValue::Int(n) => {
            if !(MIN_SAFE_INT..=MAX_SAFE_INT).contains(n) {
                return Err("Integer out of safe range.".to_string());
            }
            let _ = write!(out, "{n}");
        }
        JsonValue::Str(s) => encode_js_string(s, out),
        JsonValue::Array(arr) => {
            out.push('[');
            for (idx, child) in arr.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                encode_canonical(child, depth + 1, nodes, out)?;
            }
            out.push(']');
        }
        JsonValue::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (idx, key) in keys.iter().enumerate() {
                let k = key.as_str();
                if k == "__proto__" || k == "constructor" || k == "prototype" {
                    return Err("Prototype properties are not supported.".to_string());
                }
                if idx > 0 {
                    out.push(',');
                }
                // Match `records.ts::canonicalJson` which calls `encode(key, depth + 1)` on every key:
                *nodes += 1;
                if *nodes > MAX_NODES || depth + 1 > MAX_DEPTH {
                    return Err("Canonical JSON exceeds structural limit.".to_string());
                }
                encode_js_string(k, out);
                out.push(':');
                encode_canonical(&map[*key], depth + 1, nodes, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_surrogate_pairs_and_encodes_canonical_json() {
        let raw = r#"{ "z": [1, true, null, "hello\n\"world\"\u0001"], "a": { "b": -42, "a": 0 }, "中文": "测试 \uD83D\uDCBB" }"#;
        let parsed = parse_json_str(raw).unwrap();
        let encoded = canonical_json(&parsed).unwrap();
        assert_eq!(
            encoded,
            "{\"a\":{\"a\":0,\"b\":-42},\"z\":[1,true,null,\"hello\\n\\\"world\\\"\\u0001\"],\"中文\":\"测试 💻\"}"
        );
    }

    #[test]
    fn rejects_unpaired_surrogates_and_floats() {
        assert!(parse_json_str(r#"{"bad":"\uD83D"}"#).is_err());
        assert!(parse_json_str(r#"{"float":1.5}"#).is_err());
    }
}
