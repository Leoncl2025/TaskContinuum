//! Clean-room RFC 8032 Ed25519 signature verifier in 100% safe Rust (`[u64; 5]` radix-2^51 limbs),
//! deriving curve constant `d = -121665 / 121666 mod p` and base point `B` directly from RFC 8032 formulas.

use crate::os_hash::sha512;

const MASK51: u64 = (1u64 << 51) - 1;

/// Element of GF(2^255 - 19) represented as 5 limbs in radix 2^51.
#[derive(Clone, Copy, Debug)]
struct Fe([u64; 5]);

impl Fe {
    const ZERO: Fe = Fe([0, 0, 0, 0, 0]);
    const ONE: Fe = Fe([1, 0, 0, 0, 0]);

    fn from_u64(v: u64) -> Self {
        Fe([v & MASK51, v >> 51, 0, 0, 0])
    }

    fn add(self, rhs: Self) -> Self {
        Fe([
            self.0[0] + rhs.0[0],
            self.0[1] + rhs.0[1],
            self.0[2] + rhs.0[2],
            self.0[3] + rhs.0[3],
            self.0[4] + rhs.0[4],
        ])
        .carry()
    }

    fn sub(self, rhs: Self) -> Self {
        // Add 2*p in radix 2^51 to avoid underflow:
        // p = (2^51 - 19) + sum_{i=1..4} (2^51 - 1) * 2^(51*i)
        const TWO_P0: u64 = 2 * ((1u64 << 51) - 19);
        const TWO_PN: u64 = 2 * ((1u64 << 51) - 1);
        Fe([
            (self.0[0] + TWO_P0) - rhs.0[0],
            (self.0[1] + TWO_PN) - rhs.0[1],
            (self.0[2] + TWO_PN) - rhs.0[2],
            (self.0[3] + TWO_PN) - rhs.0[3],
            (self.0[4] + TWO_PN) - rhs.0[4],
        ])
        .carry()
    }

    fn neg(self) -> Self {
        Self::ZERO.sub(self)
    }

    fn carry(self) -> Self {
        let mut l = self.0;
        let mut c: u64;
        for i in 0..4 {
            c = l[i] >> 51;
            l[i] &= MASK51;
            l[i + 1] += c;
        }
        c = l[4] >> 51;
        l[4] &= MASK51;
        l[0] += c * 19;
        c = l[0] >> 51;
        l[0] &= MASK51;
        l[1] += c;
        Fe(l)
    }

    fn mul(self, rhs: Self) -> Self {
        let a = [
            self.0[0] as u128,
            self.0[1] as u128,
            self.0[2] as u128,
            self.0[3] as u128,
            self.0[4] as u128,
        ];
        let b = [
            rhs.0[0] as u128,
            rhs.0[1] as u128,
            rhs.0[2] as u128,
            rhs.0[3] as u128,
            rhs.0[4] as u128,
        ];
        let b19 = [0, b[1] * 19, b[2] * 19, b[3] * 19, b[4] * 19];

        let mut t0 = a[0] * b[0] + a[1] * b19[4] + a[2] * b19[3] + a[3] * b19[2] + a[4] * b19[1];
        let mut t1 = a[0] * b[1] + a[1] * b[0] + a[2] * b19[4] + a[3] * b19[3] + a[4] * b19[2];
        let mut t2 = a[0] * b[2] + a[1] * b[1] + a[2] * b[0] + a[3] * b19[4] + a[4] * b19[3];
        let mut t3 = a[0] * b[3] + a[1] * b[2] + a[2] * b[1] + a[3] * b[0] + a[4] * b19[4];
        let mut t4 = a[0] * b[4] + a[1] * b[3] + a[2] * b[2] + a[3] * b[1] + a[4] * b[0];

        let mask = MASK51 as u128;
        t1 += t0 >> 51;
        t0 &= mask;
        t2 += t1 >> 51;
        t1 &= mask;
        t3 += t2 >> 51;
        t2 &= mask;
        t4 += t3 >> 51;
        t3 &= mask;
        t0 += (t4 >> 51) * 19;
        t4 &= mask;
        t1 += t0 >> 51;
        t0 &= mask;

        Fe([t0 as u64, t1 as u64, t2 as u64, t3 as u64, t4 as u64]).carry()
    }

    fn sq(self) -> Self {
        self.mul(self)
    }

    /// Modular exponentiation `self^exp` where `exp` is given by 255-bit limbs or loop.
    /// Computes `self^(p - 2)` for inversion when `mode_inv` is true, or `self^((p - 5) / 8)` otherwise.
    fn pow_p_minus_2(self) -> Self {
        // p - 2 = 2^255 - 21: bits 254..=5 are all 1, bits 4..=0 are 01011 (11)
        let mut res = Self::ONE;
        for bit in (0..255).rev() {
            res = res.sq();
            let set = if bit >= 5 {
                true
            } else {
                ((11u32 >> bit) & 1) == 1
            };
            if set {
                res = res.mul(self);
            }
        }
        res
    }

    fn pow_p_minus_5_div_8(self) -> Self {
        // (p - 5) / 8 = (2^255 - 24) / 8 = 2^252 - 3: bits 251..=2 are 1, bit 1 is 0, bit 0 is 1
        let mut res = Self::ONE;
        for bit in (0..252).rev() {
            res = res.sq();
            let set = bit != 1;
            if set {
                res = res.mul(self);
            }
        }
        res
    }

    fn inv(self) -> Self {
        self.pow_p_minus_2()
    }

    /// Canonical 32-byte little-endian encoding mod p = 2^255 - 19.
    fn to_bytes(self) -> [u8; 32] {
        let mut l = self.carry().carry().0;
        // Subtract p if l >= p:
        let mut q = (l[0] + 19) >> 51;
        q = (l[1] + q) >> 51;
        q = (l[2] + q) >> 51;
        q = (l[3] + q) >> 51;
        q = (l[4] + q) >> 51;

        l[0] += 19 * q;
        let mut c = l[0] >> 51;
        l[0] &= MASK51;
        for item in l.iter_mut().skip(1) {
            *item += c;
            c = *item >> 51;
            *item &= MASK51;
        }

        // Pack 5 x 51-bit limbs into 32 bytes little-endian:
        let mut out = [0u8; 32];
        let mut acc: u128 = 0;
        let mut bits = 0u32;
        let mut out_idx = 0usize;
        for &limb in &l {
            acc |= (limb as u128) << bits;
            bits += 51;
            while bits >= 8 && out_idx < 32 {
                out[out_idx] = (acc & 0xff) as u8;
                acc >>= 8;
                bits -= 8;
                out_idx += 1;
            }
        }
        if out_idx < 32 {
            out[out_idx] = (acc & 0x7f) as u8;
        }
        out
    }

    /// Strict canonical decoding: rejects non-canonical y >= p!
    fn from_canonical_bytes(bytes: &[u8; 32]) -> Option<(Self, u8)> {
        let sign_bit = (bytes[31] >> 7) & 1;
        let mut clean = *bytes;
        clean[31] &= 0x7f;

        let mut limbs = [0u64; 5];
        let mut acc: u128 = 0;
        let mut bits = 0u32;
        let mut limb_idx = 0usize;
        for &b in &clean {
            acc |= (b as u128) << bits;
            bits += 8;
            if bits >= 51 && limb_idx < 4 {
                limbs[limb_idx] = (acc & (MASK51 as u128)) as u64;
                acc >>= 51;
                bits -= 51;
                limb_idx += 1;
            }
        }
        limbs[4] = acc as u64;

        let fe = Fe(limbs);
        if fe.to_bytes() != clean {
            return None;
        }
        Some((fe, sign_bit))
    }

    fn sqrt_m1() -> Self {
        // sqrt(-1) = 2^((p - 1) / 4) mod p; (p - 1)/4 = 2^253 - 5 -> bits 252..=3 are 1, bits 2..=0 are 011
        let two = Self::from_u64(2);
        let mut res = Self::ONE;
        for bit in (0..253).rev() {
            res = res.sq();
            let set = if bit >= 3 { true } else { bit != 2 };
            if set {
                res = res.mul(two);
            }
        }
        res
    }

    fn curve_d() -> Self {
        let num = Self::from_u64(121_665).neg();
        let den = Self::from_u64(121_666).inv();
        num.mul(den)
    }
}

/// Extended twisted Edwards point (X : Y : Z : T) with X*Y = Z*T.
#[derive(Clone, Copy)]
struct Point {
    x: Fe,
    y: Fe,
    z: Fe,
    t: Fe,
}

impl Point {
    const IDENTITY: Point = Point {
        x: Fe::ZERO,
        y: Fe::ONE,
        z: Fe::ONE,
        t: Fe::ZERO,
    };

    fn recover_x(y: Fe, x_sign: u8, d: Fe) -> Option<Fe> {
        let y2 = y.sq();
        let u = y2.sub(Fe::ONE);
        let v = d.mul(y2).add(Fe::ONE);
        // x = u * v^3 * (u * v^7)^((p - 5) / 8)
        let v2 = v.sq();
        let v3 = v2.mul(v);
        let v7 = v3.sq().mul(v);
        let uv7 = u.mul(v7);
        let mut x = u.mul(v3).mul(uv7.pow_p_minus_5_div_8());

        let vx2 = v.mul(x.sq());
        if vx2.to_bytes() != u.to_bytes() {
            if vx2.to_bytes() == u.neg().to_bytes() {
                x = x.mul(Fe::sqrt_m1());
            } else {
                return None;
            }
        }

        let x_bytes = x.to_bytes();
        if x_bytes == [0u8; 32] && x_sign == 1 {
            return None;
        }
        if (x_bytes[0] & 1) != x_sign {
            x = x.neg();
        }
        Some(x)
    }

    fn from_bytes_strict(bytes: &[u8; 32], d: Fe) -> Option<Self> {
        let (y, sign) = Fe::from_canonical_bytes(bytes)?;
        let x = Self::recover_x(y, sign, d)?;
        Some(Point {
            x,
            y,
            z: Fe::ONE,
            t: x.mul(y),
        })
    }

    fn basepoint(d: Fe) -> Self {
        let by = Fe::from_u64(4).mul(Fe::from_u64(5).inv());
        let bx = Self::recover_x(by, 0, d).expect("RFC 8032 basepoint valid");
        Point {
            x: bx,
            y: by,
            z: Fe::ONE,
            t: bx.mul(by),
        }
    }

    fn add(self, other: Self, d: Fe) -> Self {
        // RFC 8032 Section 5.1.4 unified addition on extended coordinates:
        let a = self.y.sub(self.x).mul(other.y.sub(other.x));
        let b = self.y.add(self.x).mul(other.y.add(other.x));
        let two_d = d.add(d);
        let c = self.t.mul(two_d).mul(other.t);
        let dd = self.z.add(self.z).mul(other.z);
        let e = b.sub(a);
        let f = dd.sub(c);
        let g = dd.add(c);
        let h = b.add(a);
        Point {
            x: e.mul(f),
            y: g.mul(h),
            z: f.mul(g),
            t: e.mul(h),
        }
    }

    fn double(self, d: Fe) -> Self {
        self.add(self, d)
    }

    fn scalar_mul(self, scalar_le: &[u8], d: Fe) -> Self {
        let mut acc = Self::IDENTITY;
        for &byte in scalar_le.iter().rev() {
            for bit in (0..8).rev() {
                acc = acc.double(d);
                if ((byte >> bit) & 1) == 1 {
                    acc = acc.add(self, d);
                }
            }
        }
        acc
    }

    fn eq_projective(self, other: Self) -> bool {
        // X1 * Z2 == X2 * Z1 && Y1 * Z2 == Y2 * Z1
        let xz_eq = self.x.mul(other.z).to_bytes() == other.x.mul(self.z).to_bytes();
        let yz_eq = self.y.mul(other.z).to_bytes() == other.y.mul(self.z).to_bytes();
        xz_eq && yz_eq
    }
}

/// Group order L = 2^252 + 27742317777372353535851937790883648493 in little-endian bytes.
fn group_order_l() -> [u8; 32] {
    // 27742317777372353535851937790883648493 = 0x14def9dea2f79cd65812631a5cf5d3ed (128-bit integer!)
    let low_128: u128 = 27_742_317_777_372_353_535_851_937_790_883_648_493_u128;
    let mut out = [0u8; 32];
    out[..16].copy_from_slice(&low_128.to_le_bytes());
    out[31] = 0x10; // 2^252
    out
}

/// Returns true iff 32-byte little-endian `s < L` (strict RFC 8032 non-malleability check).
fn is_canonical_scalar(s: &[u8; 32]) -> bool {
    let l = group_order_l();
    for i in (0..32).rev() {
        if s[i] < l[i] {
            return true;
        }
        if s[i] > l[i] {
            return false;
        }
    }
    false
}

/// Strict RFC 8032 Ed25519 signature verification (`[8][S]B == [8]R + [8][k]A` + canonical S < L & canonical points).
/// Note: `[k]A` can be computed directly from the unreduced 512-bit SHA-512 digest `k_512` because `A` is on the curve
/// and `[8*L]P = O`, so `[8][k_512]A == [8][k_512 mod L]A` identically!
pub fn verify_ed25519_strict(
    public_key: &[u8; 32],
    message: &[u8],
    signature: &[u8; 64],
) -> Result<(), String> {
    let r_bytes: [u8; 32] = signature[0..32].try_into().unwrap();
    let s_bytes: [u8; 32] = signature[32..64].try_into().unwrap();

    if !is_canonical_scalar(&s_bytes) {
        return Err("Non-canonical Ed25519 signature scalar S >= L.".to_string());
    }

    let d = Fe::curve_d();
    let a_point = Point::from_bytes_strict(public_key, d)
        .ok_or_else(|| "Invalid or non-canonical Ed25519 public key point.".to_string())?;
    let r_point = Point::from_bytes_strict(&r_bytes, d)
        .ok_or_else(|| "Invalid or non-canonical Ed25519 signature point R.".to_string())?;

    // Reject small-order public key ([8]A == Identity):
    let a8 = a_point.double(d).double(d).double(d);
    if a8.eq_projective(Point::IDENTITY) {
        return Err("Rejected small-order Ed25519 public key.".to_string());
    }

    let mut hash_input = Vec::with_capacity(64 + message.len());
    hash_input.extend_from_slice(&r_bytes);
    hash_input.extend_from_slice(public_key);
    hash_input.extend_from_slice(message);
    let k_hash = sha512(&hash_input);

    let base = Point::basepoint(d);
    let sb = base.scalar_mul(&s_bytes, d);
    let ka = a_point.scalar_mul(&k_hash, d);
    let rhs = r_point.add(ka, d);

    // Cofactor-cleared verification [8][S]B == [8](R + [k]A):
    let lhs8 = sb.double(d).double(d).double(d);
    let rhs8 = rhs.double(d).double(d).double(d);

    if lhs8.eq_projective(rhs8) {
        Ok(())
    } else {
        Err("Ed25519 signature verification failed.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unhex(s: &str) -> Vec<u8> {
        let clean: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
        clean
            .chunks(2)
            .map(|pair| {
                let hi = match pair[0] {
                    b'0'..=b'9' => pair[0] - b'0',
                    b'a'..=b'f' => pair[0] - b'a' + 10,
                    b'A'..=b'F' => pair[0] - b'A' + 10,
                    _ => panic!("bad hex"),
                };
                let lo = match pair[1] {
                    b'0'..=b'9' => pair[1] - b'0',
                    b'a'..=b'f' => pair[1] - b'a' + 10,
                    b'A'..=b'F' => pair[1] - b'A' + 10,
                    _ => panic!("bad hex"),
                };
                (hi << 4) | lo
            })
            .collect()
    }

    #[test]
    fn rfc8032_test_vectors_and_tamper_rejection() {
        // RFC 8032 Section 7.1 TEST 1 (empty message) & TEST 2 (1-byte 0x72 message):
        let pk1: [u8; 32] = unhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
            .try_into()
            .unwrap();
        let sig1: [u8; 64] = unhex(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155\
             5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        )
        .try_into()
        .unwrap();
        assert!(verify_ed25519_strict(&pk1, b"", &sig1).is_ok());
        assert!(verify_ed25519_strict(&pk1, b"x", &sig1).is_err());

        let pk2: [u8; 32] = unhex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c")
            .try_into()
            .unwrap();
        let sig2: [u8; 64] = unhex(
            "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da\
             085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
        )
        .try_into()
        .unwrap();
        assert!(verify_ed25519_strict(&pk2, &[0x72], &sig2).is_ok());

        let mut bad_sig = sig2;
        bad_sig[10] ^= 0x01;
        assert!(verify_ed25519_strict(&pk2, &[0x72], &bad_sig).is_err());
    }
}
