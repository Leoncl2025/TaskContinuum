//! OS-native SHA-256 / SHA-512 hashing (Windows CNG `bcrypt.dll`, macOS CommonCrypto, Linux libcrypto)
//! plus strict RFC 4648 Base64 and Hex helpers, requiring zero external Cargo dependencies.

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::ptr::null_mut;

    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptOpenAlgorithmProvider(
            phAlgorithm: *mut *mut c_void,
            pszAlgId: *const u16,
            pszImplementation: *const u16,
            dwFlags: u32,
        ) -> i32;
        fn BCryptCloseAlgorithmProvider(hAlgorithm: *mut c_void, dwFlags: u32) -> i32;
        fn BCryptHash(
            hAlgorithm: *mut c_void,
            pbSecret: *const u8,
            cbSecret: u32,
            pbInput: *const u8,
            cbInput: u32,
            pbOutput: *mut u8,
            cbOutput: u32,
        ) -> i32;
    }

    fn run_bcrypt_hash(alg_utf16: &[u16], data: &[u8], out: &mut [u8]) -> Result<(), String> {
        let len_u32 = u32::try_from(data.len()).map_err(|_| "Hash input too large.".to_string())?;
        let mut h_alg: *mut c_void = null_mut();
        let status_open = unsafe {
            BCryptOpenAlgorithmProvider(&mut h_alg, alg_utf16.as_ptr(), std::ptr::null(), 0)
        };
        if status_open != 0 || h_alg.is_null() {
            return Err(format!("BCryptOpenAlgorithmProvider failed: 0x{:08x}", status_open as u32));
        }
        let ptr = if data.is_empty() { std::ptr::null() } else { data.as_ptr() };
        let status_hash = unsafe {
            BCryptHash(
                h_alg,
                std::ptr::null(),
                0,
                ptr,
                len_u32,
                out.as_mut_ptr(),
                out.len() as u32,
            )
        };
        unsafe {
            let _ = BCryptCloseAlgorithmProvider(h_alg, 0);
        }
        if status_hash != 0 {
            return Err(format!("BCryptHash failed: 0x{:08x}", status_hash as u32));
        }
        Ok(())
    }

    pub fn sha256(data: &[u8]) -> [u8; 32] {
        // "SHA256\0"
        const ALG: [u16; 7] = [b'S' as u16, b'H' as u16, b'A' as u16, b'2' as u16, b'5' as u16, b'6' as u16, 0];
        let mut out = [0u8; 32];
        run_bcrypt_hash(&ALG, data, &mut out).expect("OS CNG SHA256 unavailable");
        out
    }

    pub fn sha512(data: &[u8]) -> [u8; 64] {
        // "SHA512\0"
        const ALG: [u16; 7] = [b'S' as u16, b'H' as u16, b'A' as u16, b'5' as u16, b'1' as u16, b'2' as u16, 0];
        let mut out = [0u8; 64];
        run_bcrypt_hash(&ALG, data, &mut out).expect("OS CNG SHA512 unavailable");
        out
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use std::ffi::c_void;

    #[repr(C)]
    struct CcSha256Ctx {
        count: [u32; 2],
        hash: [u32; 8],
        wbuf: [u32; 16],
    }

    #[repr(C)]
    struct CcSha512Ctx {
        count: [u64; 2],
        hash: [u64; 8],
        wbuf: [u64; 16],
    }

    #[link(name = "System")]
    extern "C" {
        fn CC_SHA256_Init(c: *mut CcSha256Ctx) -> i32;
        fn CC_SHA256_Update(c: *mut CcSha256Ctx, data: *const c_void, len: u32) -> i32;
        fn CC_SHA256_Final(md: *mut u8, c: *mut CcSha256Ctx) -> i32;
        fn CC_SHA512_Init(c: *mut CcSha512Ctx) -> i32;
        fn CC_SHA512_Update(c: *mut CcSha512Ctx, data: *const c_void, len: u32) -> i32;
        fn CC_SHA512_Final(md: *mut u8, c: *mut CcSha512Ctx) -> i32;
    }

    pub fn sha256(data: &[u8]) -> [u8; 32] {
        let mut ctx = CcSha256Ctx { count: [0; 2], hash: [0; 8], wbuf: [0; 16] };
        let mut out = [0u8; 32];
        unsafe {
            let _ = CC_SHA256_Init(&mut ctx);
            for chunk in data.chunks(u32::MAX as usize) {
                let _ = CC_SHA256_Update(&mut ctx, chunk.as_ptr() as *const c_void, chunk.len() as u32);
            }
            let _ = CC_SHA256_Final(out.as_mut_ptr(), &mut ctx);
        }
        out
    }

    pub fn sha512(data: &[u8]) -> [u8; 64] {
        let mut ctx = CcSha512Ctx { count: [0; 2], hash: [0; 8], wbuf: [0; 16] };
        let mut out = [0u8; 64];
        unsafe {
            let _ = CC_SHA512_Init(&mut ctx);
            for chunk in data.chunks(u32::MAX as usize) {
                let _ = CC_SHA512_Update(&mut ctx, chunk.as_ptr() as *const c_void, chunk.len() as u32);
            }
            let _ = CC_SHA512_Final(out.as_mut_ptr(), &mut ctx);
        }
        out
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod imp {
    use std::ffi::c_void;
    use std::sync::OnceLock;

    const RTLD_LAZY: i32 = 1;

    #[link(name = "dl")]
    extern "C" {
        fn dlopen(filename: *const u8, flags: i32) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const u8) -> *mut c_void;
    }

    type HashFn = unsafe extern "C" fn(*const u8, usize, *mut u8) -> *mut u8;

    struct CryptoSyms {
        sha256: HashFn,
        sha512: HashFn,
    }

    fn load_syms() -> &'static CryptoSyms {
        static SYMS: OnceLock<CryptoSyms> = OnceLock::new();
        SYMS.get_or_init(|| {
            for candidate in [
                b"libcrypto.so.3\0".as_slice(),
                b"libcrypto.so.1.1\0".as_slice(),
                b"libcrypto.so\0".as_slice(),
            ] {
                let handle = unsafe { dlopen(candidate.as_ptr(), RTLD_LAZY) };
                if handle.is_null() {
                    continue;
                }
                let s256 = unsafe { dlsym(handle, b"SHA256\0".as_ptr()) };
                let s512 = unsafe { dlsym(handle, b"SHA512\0".as_ptr()) };
                if !s256.is_null() && !s512.is_null() {
                    return CryptoSyms {
                        sha256: unsafe { std::mem::transmute::<*mut c_void, HashFn>(s256) },
                        sha512: unsafe { std::mem::transmute::<*mut c_void, HashFn>(s512) },
                    };
                }
            }
            panic!("OpenSSL libcrypto (libcrypto.so.3 / libcrypto.so.1.1) unavailable on system");
        })
    }

    pub fn sha256(data: &[u8]) -> [u8; 32] {
        let mut out = [0u8; 32];
        let ptr = if data.is_empty() { std::ptr::null() } else { data.as_ptr() };
        unsafe { (load_syms().sha256)(ptr, data.len(), out.as_mut_ptr()) };
        out
    }

    pub fn sha512(data: &[u8]) -> [u8; 64] {
        let mut out = [0u8; 64];
        let ptr = if data.is_empty() { std::ptr::null() } else { data.as_ptr() };
        unsafe { (load_syms().sha512)(ptr, data.len(), out.as_mut_ptr()) };
        out
    }
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    imp::sha256(data)
}

pub fn sha512(data: &[u8]) -> [u8; 64] {
    imp::sha512(data)
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex_encode(&sha256(data))
}

const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(bytes: &[u8], pad: bool) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut i = 0;
    while i + 3 <= bytes.len() {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8) | (bytes[i + 2] as u32);
        out.push(B64_TABLE[((n >> 18) & 63) as usize] as char);
        out.push(B64_TABLE[((n >> 12) & 63) as usize] as char);
        out.push(B64_TABLE[((n >> 6) & 63) as usize] as char);
        out.push(B64_TABLE[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = bytes.len() - i;
    if rem == 1 {
        let n = (bytes[i] as u32) << 16;
        out.push(B64_TABLE[((n >> 18) & 63) as usize] as char);
        out.push(B64_TABLE[((n >> 12) & 63) as usize] as char);
        if pad {
            out.push('=');
            out.push('=');
        }
    } else if rem == 2 {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8);
        out.push(B64_TABLE[((n >> 18) & 63) as usize] as char);
        out.push(B64_TABLE[((n >> 12) & 63) as usize] as char);
        out.push(B64_TABLE[((n >> 6) & 63) as usize] as char);
        if pad {
            out.push('=');
        }
    }
    out
}

fn b64_val(b: u8) -> Option<u32> {
    match b {
        b'A'..=b'Z' => Some((b - b'A') as u32),
        b'a'..=b'z' => Some((b - b'a' + 26) as u32),
        b'0'..=b'9' => Some((b - b'0' + 52) as u32),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Strict canonical standard Base64 decoder (verifies exact padding & zero unused bits).
pub fn base64_decode_strict(encoded: &str) -> Result<Vec<u8>, String> {
    let bytes = encoded.as_bytes();
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if !bytes.len().is_multiple_of(4) {
        return Err("Invalid Base64 length.".to_string());
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    let chunks = bytes.len() / 4;
    for idx in 0..chunks {
        let c = &bytes[idx * 4..idx * 4 + 4];
        let is_last = idx + 1 == chunks;
        let pad_count = if is_last && c[3] == b'=' {
            if c[2] == b'=' { 2 } else { 1 }
        } else {
            0
        };
        if !is_last && (c[0] == b'=' || c[1] == b'=' || c[2] == b'=' || c[3] == b'=') {
            return Err("Unexpected '=' padding in middle of Base64.".to_string());
        }
        let v0 = b64_val(c[0]).ok_or_else(|| "Invalid Base64 character.".to_string())?;
        let v1 = b64_val(c[1]).ok_or_else(|| "Invalid Base64 character.".to_string())?;
        match pad_count {
            0 => {
                let v2 = b64_val(c[2]).ok_or_else(|| "Invalid Base64 character.".to_string())?;
                let v3 = b64_val(c[3]).ok_or_else(|| "Invalid Base64 character.".to_string())?;
                let n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
                out.push(((n >> 16) & 0xff) as u8);
                out.push(((n >> 8) & 0xff) as u8);
                out.push((n & 0xff) as u8);
            }
            1 => {
                let v2 = b64_val(c[2]).ok_or_else(|| "Invalid Base64 character.".to_string())?;
                if (v2 & 0x03) != 0 {
                    return Err("Non-canonical Base64 padding bits.".to_string());
                }
                let n = (v0 << 18) | (v1 << 12) | (v2 << 6);
                out.push(((n >> 16) & 0xff) as u8);
                out.push(((n >> 8) & 0xff) as u8);
            }
            2 => {
                if (v1 & 0x0f) != 0 {
                    return Err("Non-canonical Base64 padding bits.".to_string());
                }
                let n = (v0 << 18) | (v1 << 12);
                out.push(((n >> 16) & 0xff) as u8);
            }
            _ => unreachable!(),
        }
    }
    Ok(out)
}
