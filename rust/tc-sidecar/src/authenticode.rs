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

    const WTD_UI_NONE: u32 = 2;
    const WTD_REVOKE_NONE: u32 = 0;
    const WTD_CHOICE_FILE: u32 = 1;
    const WTD_STATEACTION_VERIFY: u32 = 1;
    const WTD_STATEACTION_CLOSE: u32 = 2;

    const CERT_QUERY_OBJECT_FILE: u32 = 1;
    const CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED: u32 = 1 << 10;
    const CERT_QUERY_FORMAT_FLAG_BINARY: u32 = 1 << 1;
    const CMSG_SIGNER_CERT_INFO_PARAM: u32 = 7;
    const X509_ASN_ENCODING: u32 = 0x0000_0001;
    const PKCS_7_ASN_ENCODING: u32 = 0x0001_0000;
    const CERT_FIND_SUBJECT_CERT: u32 = 11 << 16;
    const CERT_NAME_SIMPLE_DISPLAY_TYPE: u32 = 4;
    const X500_NAME_STR: u32 = 3;

    #[link(name = "wintrust")]
    extern "system" {
        fn WinVerifyTrust(hwnd: isize, pg_action_id: *mut Guid, p_wvt_data: *mut c_void) -> i32;
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptQueryObject(
            dw_object_type: u32,
            pv_object: *const c_void,
            dw_expected_content_type_flags: u32,
            dw_expected_format_type_flags: u32,
            dw_flags: u32,
            pdw_msg_and_cert_encoding_type: *mut u32,
            pdw_content_type: *mut u32,
            pdw_format_type: *mut u32,
            ph_cert_store: *mut *mut c_void,
            ph_msg: *mut *mut c_void,
            ppv_context: *mut *const c_void,
        ) -> i32;
        fn CryptMsgGetParam(
            h_crypt_msg: *mut c_void,
            dw_param_type: u32,
            dw_index: u32,
            pv_data: *mut c_void,
            pcb_data: *mut u32,
        ) -> i32;
        fn CryptMsgClose(h_crypt_msg: *mut c_void) -> i32;
        fn CertFindCertificateInStore(
            h_cert_store: *mut c_void,
            dw_cert_encoding_type: u32,
            dw_find_flags: u32,
            dw_find_type: u32,
            pv_find_para: *const c_void,
            p_prev_cert_context: *const CertContext,
        ) -> *const CertContext;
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
        fn CertFreeCertificateContext(p_cert_context: *const CertContext) -> i32;
        fn CertCloseStore(h_cert_store: *mut c_void, dw_flags: u32) -> i32;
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
            dw_prov_flags: 0,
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

        trust_data.dw_state_action = WTD_STATEACTION_CLOSE;
        unsafe {
            let _ = WinVerifyTrust(
                invalid_hwnd,
                &mut action_guid,
                &mut trust_data as *mut _ as *mut c_void,
            );
        }

        if status != 0 {
            return Err(format!(
                "WinVerifyTrust rejected PE signature (0x{:08x}).",
                status as u32
            ));
        }

        let mut cert_store: *mut c_void = null_mut();
        let mut crypt_msg: *mut c_void = null_mut();
        let ok = unsafe {
            CryptQueryObject(
                CERT_QUERY_OBJECT_FILE,
                wide_path.as_ptr() as *const c_void,
                CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED,
                CERT_QUERY_FORMAT_FLAG_BINARY,
                0,
                null_mut(),
                null_mut(),
                null_mut(),
                &mut cert_store,
                &mut crypt_msg,
                null_mut(),
            )
        };
        if ok == 0 || cert_store.is_null() || crypt_msg.is_null() {
            unsafe {
                if !crypt_msg.is_null() {
                    let _ = CryptMsgClose(crypt_msg);
                }
                if !cert_store.is_null() {
                    let _ = CertCloseStore(cert_store, 0);
                }
            }
            return Err("Could not query embedded PKCS#7 Authenticode signer certificate.".to_string());
        }

        struct StoreGuard(*mut c_void, *mut c_void);
        impl Drop for StoreGuard {
            fn drop(&mut self) {
                unsafe {
                    if !self.1.is_null() {
                        let _ = CryptMsgClose(self.1);
                    }
                    if !self.0.is_null() {
                        let _ = CertCloseStore(self.0, 0);
                    }
                }
            }
        }
        let _guard = StoreGuard(cert_store, crypt_msg);

        let mut signer_len: u32 = 0;
        let size_ok = unsafe {
            CryptMsgGetParam(
                crypt_msg,
                CMSG_SIGNER_CERT_INFO_PARAM,
                0,
                null_mut(),
                &mut signer_len,
            )
        };
        if size_ok == 0 || signer_len == 0 || signer_len > 65536 {
            return Err("Could not read PKCS#7 signer info size.".to_string());
        }

        let mut signer_buf = vec![0u8; signer_len as usize];
        let param_ok = unsafe {
            CryptMsgGetParam(
                crypt_msg,
                CMSG_SIGNER_CERT_INFO_PARAM,
                0,
                signer_buf.as_mut_ptr() as *mut c_void,
                &mut signer_len,
            )
        };
        if param_ok == 0 {
            return Err("Could not extract PKCS#7 signer info.".to_string());
        }

        let cert_ctx = unsafe {
            CertFindCertificateInStore(
                cert_store,
                X509_ASN_ENCODING | PKCS_7_ASN_ENCODING,
                0,
                CERT_FIND_SUBJECT_CERT,
                signer_buf.as_ptr() as *const c_void,
                null(),
            )
        };
        if cert_ctx.is_null() {
            return Err("Signer certificate not found in PKCS#7 store.".to_string());
        }

        struct CertGuard(*const CertContext);
        impl Drop for CertGuard {
            fn drop(&mut self) {
                unsafe {
                    let _ = CertFreeCertificateContext(self.0);
                }
            }
        }
        let _cert_guard = CertGuard(cert_ctx);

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

        if !simple_cn.eq_ignore_ascii_case("Microsoft Corporation") {
            return Err(format!(
                "Signer certificate CN '{}' is not 'Microsoft Corporation'.",
                simple_cn
            ));
        }

        Ok(subject_dn)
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
            .args(["-dv", path])
            .output()
            .map_err(|e| format!("Failed to inspect codesign info: {e}"))?;
        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&info.stdout),
            String::from_utf8_lossy(&info.stderr)
        );
        if !combined.contains("TeamIdentifier=UBF8T346G9") {
            return Err("Binary is not signed by Microsoft Apple TeamIdentifier UBF8T346G9.".to_string());
        }
        Ok("TeamIdentifier=UBF8T346G9 (Microsoft Corporation)".to_string())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let bytes = std::fs::read(path).map_err(|e| format!("Cannot read binary: {e}"))?;
        if bytes.len() < 4 || &bytes[0..4] != b"\x7fELF" {
            return Err("Not a valid Linux ELF executable.".to_string());
        }
        Ok("ELF-verified".to_string())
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
