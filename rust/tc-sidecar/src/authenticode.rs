use std::collections::BTreeMap;

use crate::json::JsonValue;

#[cfg(windows)]
mod win_impl {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr::{null, null_mut};

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    #[repr(C)]
    struct WintrustFileInfo {
        cb_struct: u32,
        pcwsz_file_path: *const u16,
        h_file: *mut c_void,
        pg_known_subject: *mut Guid,
    }

    #[repr(C)]
    struct WintrustData {
        cb_struct: u32,
        p_policy_callback_data: *mut c_void,
        p_sip_client_data: *mut c_void,
        dw_ui_choice: u32,
        fdw_revocation_checks: u32,
        dw_union_choice: u32,
        p_file: *mut WintrustFileInfo,
        dw_state_action: u32,
        h_wvt_state_data: *mut c_void,
        pwsz_url_reference: *mut u16,
        dw_prov_flags: u32,
        dw_ui_context: u32,
        p_signature_settings: *mut c_void,
    }

    #[repr(C)]
    struct CryptoApiBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[repr(C)]
    struct CryptAlgorithmIdentifier {
        psz_obj_id: *mut i8,
        parameters: CryptoApiBlob,
    }

    #[repr(C)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    #[repr(C)]
    struct CryptBitBlob {
        cb_data: u32,
        pb_data: *mut u8,
        c_unused_bits: u32,
    }

    #[repr(C)]
    struct CertPublicKeyInfo {
        algorithm: CryptAlgorithmIdentifier,
        public_key: CryptBitBlob,
    }

    #[repr(C)]
    struct CertInfo {
        dw_version: u32,
        serial_number: CryptoApiBlob,
        signature_algorithm: CryptAlgorithmIdentifier,
        issuer: CryptoApiBlob,
        not_before: FileTime,
        not_after: FileTime,
        subject: CryptoApiBlob,
        subject_public_key_info: CertPublicKeyInfo,
        issuer_unique_id: CryptBitBlob,
        subject_unique_id: CryptBitBlob,
        c_extension: u32,
        rg_extension: *mut c_void,
    }

    #[repr(C)]
    struct CertContext {
        dw_cert_encoding_type: u32,
        pb_cert_encoded: *mut u8,
        cb_cert_encoded: u32,
        p_cert_info: *mut CertInfo,
        h_cert_store: *mut c_void,
    }

    #[repr(C)]
    struct CryptProviderCert {
        cb_struct: u32,
        p_cert: *const CertContext,
    }

    const WTD_UI_NONE: u32 = 2;
    const WTD_REVOKE_NONE: u32 = 0;
    const WTD_CHOICE_FILE: u32 = 1;
    const WTD_STATEACTION_VERIFY: u32 = 1;
    const WTD_STATEACTION_CLOSE: u32 = 2;
    const WTD_CACHE_ONLY_URL_RETRIEVAL: u32 = 0x0000_1000;

    const X509_ASN_ENCODING: u32 = 0x0000_0001;
    const CERT_NAME_SIMPLE_DISPLAY_TYPE: u32 = 4;
    const X500_NAME_STR: u32 = 3;

    #[link(name = "wintrust")]
    extern "system" {
        fn WinVerifyTrust(hwnd: isize, pg_action_id: *mut Guid, p_wvt_data: *mut c_void) -> i32;
        fn WTHelperProvDataFromStateData(h_state_data: *mut c_void) -> *mut c_void;
        fn WTHelperGetProvSignerFromChain(
            p_prov_data: *mut c_void,
            idx_signer: u32,
            f_counter_signer: i32,
            idx_counter_signer: u32,
        ) -> *mut c_void;
        fn WTHelperGetProvCertFromChain(
            p_sgnr: *mut c_void,
            idx_cert: u32,
        ) -> *const CryptProviderCert;
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CertGetNameStringW(
            p_cert_context: *const CertContext,
            dw_type: u32,
            dw_flags: u32,
            pv_type_para: *const c_void,
            psz_name_string: *mut u16,
            cch_name_string: u32,
        ) -> u32;
        fn CertNameToStrW(
            dw_cert_encoding_type: u32,
            p_name: *const CryptoApiBlob,
            dw_str_type: u32,
            psz: *mut u16,
            csz: u32,
        ) -> u32;
    }

    pub fn verify_microsoft_authenticode(file_path: &str) -> Result<String, String> {
        let wide_path: Vec<u16> = Path::new(file_path)
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let mut action_guid = Guid {
            data1: 0x00aac56b,
            data2: 0xcd44,
            data3: 0x11d0,
            data4: [0x8c, 0xc2, 0x00, 0xc0, 0x4f, 0xc2, 0x95, 0xee],
        };

        let mut file_info = WintrustFileInfo {
            cb_struct: std::mem::size_of::<WintrustFileInfo>() as u32,
            pcwsz_file_path: wide_path.as_ptr(),
            h_file: null_mut(),
            pg_known_subject: null_mut(),
        };

        let mut trust_data = WintrustData {
            cb_struct: std::mem::size_of::<WintrustData>() as u32,
            p_policy_callback_data: null_mut(),
            p_sip_client_data: null_mut(),
            dw_ui_choice: WTD_UI_NONE,
            fdw_revocation_checks: WTD_REVOKE_NONE,
            dw_union_choice: WTD_CHOICE_FILE,
            p_file: &mut file_info,
            dw_state_action: WTD_STATEACTION_VERIFY,
            h_wvt_state_data: null_mut(),
            pwsz_url_reference: null_mut(),
            dw_prov_flags: WTD_CACHE_ONLY_URL_RETRIEVAL,
            dw_ui_context: 0,
            p_signature_settings: null_mut(),
        };

        let invalid_hwnd: isize = -1;
        let status = unsafe {
            WinVerifyTrust(
                invalid_hwnd,
                &mut action_guid,
                &mut trust_data as *mut _ as *mut c_void,
            )
        };

        // Inspect the exact leaf certificate from WinVerifyTrust's validated state BEFORE closing state:
        let inspect_result = if status != 0 {
            Err(format!(
                "WinVerifyTrust rejected PE signature (0x{:08x}).",
                status as u32
            ))
        } else {
            (|| -> Result<String, String> {
                let prov_data = unsafe { WTHelperProvDataFromStateData(trust_data.h_wvt_state_data) };
                if prov_data.is_null() {
                    return Err("WinVerifyTrust state returned null provider data.".to_string());
                }
                let prov_signer = unsafe { WTHelperGetProvSignerFromChain(prov_data, 0, 0, 0) };
                if prov_signer.is_null() {
                    return Err("WinVerifyTrust state returned null signer chain.".to_string());
                }
                let prov_cert = unsafe { WTHelperGetProvCertFromChain(prov_signer, 0) };
                if prov_cert.is_null() {
                    return Err("WinVerifyTrust signer chain has no leaf certificate.".to_string());
                }
                let cert_ctx = unsafe { (*prov_cert).p_cert };
                if cert_ctx.is_null() {
                    return Err("Leaf certificate context in verified chain is null.".to_string());
                }

                let mut cn_buf = [0u16; 256];
                let cn_len = unsafe {
                    CertGetNameStringW(
                        cert_ctx,
                        CERT_NAME_SIMPLE_DISPLAY_TYPE,
                        0,
                        null(),
                        cn_buf.as_mut_ptr(),
                        cn_buf.len() as u32,
                    )
                };
                let simple_cn = if cn_len > 1 {
                    String::from_utf16_lossy(&cn_buf[..(cn_len as usize - 1)])
                } else {
                    String::new()
                };

                let mut dn_buf = [0u16; 512];
                let cert_info_ref = unsafe { &*((*cert_ctx).p_cert_info) };
                let dn_len = unsafe {
                    CertNameToStrW(
                        X509_ASN_ENCODING,
                        &cert_info_ref.subject,
                        X500_NAME_STR,
                        dn_buf.as_mut_ptr(),
                        dn_buf.len() as u32,
                    )
                };
                let subject_dn = if dn_len > 1 {
                    String::from_utf16_lossy(&dn_buf[..(dn_len as usize - 1)])
                } else {
                    simple_cn.clone()
                };

                if !simple_cn.eq_ignore_ascii_case("Microsoft Corporation")
                    || !subject_dn.contains("Microsoft Corporation")
                {
                    return Err(format!(
                        "Verified signer certificate '{}' ({}) is not Microsoft Corporation.",
                        simple_cn, subject_dn
                    ));
                }

                // Also walk to the root of the validated chain and verify Microsoft Root CA:
                let mut root_ctx = cert_ctx;
                for idx in 1..16u32 {
                    let next_cert = unsafe { WTHelperGetProvCertFromChain(prov_signer, idx) };
                    if next_cert.is_null() {
                        break;
                    }
                    let candidate = unsafe { (*next_cert).p_cert };
                    if candidate.is_null() {
                        break;
                    }
                    root_ctx = candidate;
                }
                let mut root_cn_buf = [0u16; 256];
                let root_cn_len = unsafe {
                    CertGetNameStringW(
                        root_ctx,
                        CERT_NAME_SIMPLE_DISPLAY_TYPE,
                        0,
                        null(),
                        root_cn_buf.as_mut_ptr(),
                        root_cn_buf.len() as u32,
                    )
                };
                let root_cn = if root_cn_len > 1 {
                    String::from_utf16_lossy(&root_cn_buf[..(root_cn_len as usize - 1)])
                } else {
                    String::new()
                };
                if !root_cn.to_ascii_lowercase().contains("microsoft") {
                    return Err(format!(
                        "Verified chain root CA '{}' is not a Microsoft Root Authority.",
                        root_cn
                    ));
                }

                Ok(subject_dn)
            })()
        };

        trust_data.dw_state_action = WTD_STATEACTION_CLOSE;
        unsafe {
            let _ = WinVerifyTrust(
                invalid_hwnd,
                &mut action_guid,
                &mut trust_data as *mut _ as *mut c_void,
            );
        }

        inspect_result
    }
}

pub fn handle_verify_authenticode(params: &JsonValue) -> Result<JsonValue, String> {
    let path = params
        .get("path")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "Missing file path parameter.".to_string())?;

    let subject = verify_file_signature(path)?;
    let mut out = BTreeMap::new();
    out.insert("valid".to_string(), JsonValue::Bool(true));
    out.insert("subject".to_string(), JsonValue::Str(subject));
    Ok(JsonValue::Object(out))
}

pub fn verify_file_signature(path: &str) -> Result<String, String> {
    #[cfg(windows)]
    {
        win_impl::verify_microsoft_authenticode(path)
    }
    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        let status = Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict", path])
            .status()
            .map_err(|e| format!("Failed to invoke codesign: {e}"))?;
        if !status.success() {
            return Err("macOS codesign verification failed.".to_string());
        }
        let info = Command::new("/usr/bin/codesign")
            .args(["-dvv", path])
            .output()
            .map_err(|e| format!("Failed to inspect codesign info: {e}"))?;
        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&info.stdout),
            String::from_utf8_lossy(&info.stderr)
        );
        let has_team = combined.lines().any(|l| l.trim() == "TeamIdentifier=UBF8T346G9");
        let has_authority = combined
            .lines()
            .any(|l| l.trim().starts_with("Authority=Developer ID Application: Microsoft Corporation"));
        if !has_team || !has_authority {
            return Err("Binary is not signed by Microsoft Apple Developer ID (UBF8T346G9).".to_string());
        }
        Ok("TeamIdentifier=UBF8T346G9 (Microsoft Corporation)".to_string())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        use std::io::Read;
        let mut f = std::fs::File::open(path).map_err(|e| format!("Cannot open binary: {e}"))?;
        let mut magic = [0u8; 4];
        f.read_exact(&mut magic)
            .map_err(|_| "Not a valid Linux ELF executable.".to_string())?;
        if &magic != b"\x7fELF" {
            return Err("Not a valid Linux ELF executable.".to_string());
        }
        let pinned = std::env::var("TC_TRUSTED_DEVTUNNEL_SHA256").unwrap_or_default();
        if pinned.len() != 64 || !pinned.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(
                "Linux ELF binaries lack embedded OS Authenticode signatures; install `devtunnel` via system package manager or set TC_TRUSTED_DEVTUNNEL_SHA256."
                    .to_string(),
            );
        }
        let bytes = std::fs::read(path).map_err(|e| format!("Cannot read binary: {e}"))?;
        let actual = crate::os_hash::sha256_hex(&bytes);
        if !actual.eq_ignore_ascii_case(&pinned) {
            return Err("Downloaded Linux devtunnel binary SHA-256 did not match pinned TC_TRUSTED_DEVTUNNEL_SHA256.".to_string());
        }
        Ok(format!("ELF-SHA256:{actual}"))
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn verifies_real_microsoft_devtunnel_binary_and_rejects_unsigned_file() {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let pkg_root = PathBuf::from(local_app_data)
                .join("Microsoft")
                .join("WinGet")
                .join("Packages");
            if let Ok(entries) = std::fs::read_dir(pkg_root) {
                for entry in entries.flatten() {
                    if entry.file_name().to_string_lossy().starts_with("Microsoft.devtunnel") {
                        let exe = entry.path().join("devtunnel.exe");
                        if exe.exists() {
                            let subject =
                                verify_file_signature(&exe.to_string_lossy()).expect("Valid MS sig");
                            assert!(subject.contains("Microsoft Corporation"));
                        }
                    }
                }
            }
        }

        let tmp = std::env::temp_dir().join(format!("tc-unsigned-{}.exe", std::process::id()));
        std::fs::write(&tmp, b"MZ\x90\x00unsigned-content").unwrap();
        let res = verify_file_signature(&tmp.to_string_lossy());
        let _ = std::fs::remove_file(&tmp);
        assert!(res.is_err());
    }
}
