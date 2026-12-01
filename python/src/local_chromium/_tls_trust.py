"""Custom CA trust helpers: PEM validation and RFC 7469 SPKI pins (pure standard library)."""
from __future__ import annotations

import base64
import hashlib
import os
import re
import ssl
from typing import Any

_PEM_BLOCK = re.compile(r"-----BEGIN CERTIFICATE-----.+?-----END CERTIFICATE-----", re.S)

_OID_NAMES = {
    "2.5.4.3": "CN",
    "2.5.4.6": "C",
    "2.5.4.7": "L",
    "2.5.4.8": "ST",
    "2.5.4.10": "O",
    "2.5.4.11": "OU",
}


def _read_tlv(data: bytes, offset: int) -> tuple[int, int, int, int]:
    """Return (tag, header_end, content_end, element_end) for the DER element at ``offset``."""
    if offset + 2 > len(data):
        raise ValueError("truncated DER element")
    tag = data[offset]
    first = data[offset + 1]
    pos = offset + 2
    if first < 0x80:
        length = first
    else:
        count = first & 0x7F
        if count == 0 or count > 4 or pos + count > len(data):
            raise ValueError("unsupported DER length")
        length = int.from_bytes(data[pos : pos + count], "big")
        pos += count
    end = pos + length
    if end > len(data):
        raise ValueError("DER element exceeds input")
    return tag, pos, end, end


def _children(data: bytes, start: int, end: int) -> list[tuple[int, int, int, int]]:
    out = []
    cursor = start
    while cursor < end:
        tag, content_start, content_end, element_end = _read_tlv(data, cursor)
        out.append((tag, cursor, content_start, content_end))
        cursor = element_end
    return out


def _decode_oid(content: bytes) -> str:
    if not content:
        return ""
    first = content[0]
    parts = [str(first // 40), str(first % 40)]
    value = 0
    for byte in content[1:]:
        value = (value << 7) | (byte & 0x7F)
        if not byte & 0x80:
            parts.append(str(value))
            value = 0
    return ".".join(parts)


def _format_name(data: bytes, start: int, end: int) -> str:
    parts = []
    for rdn_tag, _rdn_start, rdn_content_start, rdn_content_end in _children(data, start, end):
        if rdn_tag != 0x31:
            continue
        for atv_tag, _atv_start, atv_content_start, atv_content_end in _children(data, rdn_content_start, rdn_content_end):
            if atv_tag != 0x30:
                continue
            items = _children(data, atv_content_start, atv_content_end)
            if len(items) < 2 or items[0][0] != 0x06:
                continue
            oid = _decode_oid(data[items[0][2] : items[0][3]])
            raw = data[items[1][2] : items[1][3]]
            try:
                text = raw.decode("utf-16-be" if items[1][0] == 0x1E else "utf-8")
            except UnicodeDecodeError:
                text = raw.decode("latin1")
            parts.append(f"{_OID_NAMES.get(oid, oid)}={text}")
    return ", ".join(parts)


def parse_certificate_der(der: bytes) -> dict[str, str]:
    """Parse the minimum of an X.509 certificate: subject, issuer, SPKI pin, SHA-256 fingerprint."""
    tag, content_start, content_end, element_end = _read_tlv(der, 0)
    if tag != 0x30 or element_end != len(der):
        raise ValueError("not a DER SEQUENCE")
    top = _children(der, content_start, content_end)
    if not top or top[0][0] != 0x30:
        raise ValueError("missing tbsCertificate")
    tbs_fields = _children(der, top[0][2], top[0][3])
    idx = 1 if tbs_fields and tbs_fields[0][0] == 0xA0 else 0  # explicit [0] version
    # serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo
    if len(tbs_fields) < idx + 6:
        raise ValueError("tbsCertificate is too short")
    serial, signature, issuer, validity, subject, spki = tbs_fields[idx : idx + 6]
    if serial[0] != 0x02 or signature[0] != 0x30 or issuer[0] != 0x30 or validity[0] != 0x30 or subject[0] != 0x30 or spki[0] != 0x30:
        raise ValueError("unexpected tbsCertificate structure")
    spki_der = der[spki[1] : spki[3]]
    spki_children = _children(der, spki[2], spki[3])
    if len(spki_children) != 2 or spki_children[0][0] != 0x30 or spki_children[1][0] != 0x03:
        raise ValueError("invalid SubjectPublicKeyInfo")
    fingerprint = hashlib.sha256(der).hexdigest().upper()
    return {
        "subject": _format_name(der, subject[2], subject[3]),
        "issuer": _format_name(der, issuer[2], issuer[3]),
        "fingerprint256": ":".join(fingerprint[i : i + 2] for i in range(0, len(fingerprint), 2)),
        "spki_pin": base64.b64encode(hashlib.sha256(spki_der).digest()).decode("ascii"),
    }


def load_ca_certificates(ca_cert_path: Any, label: str = "ca_cert_path") -> dict[str, Any]:
    """Validate a PEM bundle and compute RFC 7469 SPKI pins (base64 SHA-256 of DER SubjectPublicKeyInfo)."""
    if isinstance(ca_cert_path, os.PathLike):
        ca_cert_path = os.fspath(ca_cert_path)
    if not isinstance(ca_cert_path, str) or not ca_cert_path.strip():
        raise TypeError(f"{label} must be a non-empty path to a PEM file")
    path = os.path.abspath(ca_cert_path)
    if not os.path.exists(path):
        raise TypeError(f'{label}: cannot read "{path}": file not found')
    if not os.path.isfile(path):
        raise TypeError(f'{label}: "{path}" is not a file')
    try:
        with open(path, encoding="utf-8") as handle:
            pem = handle.read()
    except (OSError, UnicodeDecodeError) as exc:
        raise TypeError(f'{label}: cannot read "{path}": {exc}') from exc
    blocks = _PEM_BLOCK.findall(pem)
    if not blocks:
        raise TypeError(f'{label}: "{path}" contains no PEM certificates (-----BEGIN CERTIFICATE-----)')
    certificates: list[dict[str, str]] = []
    for index, block in enumerate(blocks, start=1):
        try:
            der = ssl.PEM_cert_to_DER_cert(block)
            certificates.append(parse_certificate_der(der))
        except Exception as exc:
            raise TypeError(
                f'{label}: certificate #{index} in "{path}" is not a valid X.509 certificate: {exc}'
            ) from exc
    pins = list(dict.fromkeys(item["spki_pin"] for item in certificates))
    return {
        "path": path,
        "pem": "\n".join(blocks) + "\n",
        "certificates": certificates,
        "spki_pins": pins,
    }


def chromium_trust_args(trust: dict[str, Any] | None) -> list[str]:
    """Chromium args that ignore certificate errors only for chains containing a supplied key."""
    if not trust or not trust.get("spki_pins"):
        return []
    return [f"--ignore-certificate-errors-spki-list={','.join(trust['spki_pins'])}"]


def describe_ca_trust(trust: dict[str, Any] | None) -> dict[str, Any] | None:
    if not trust:
        return None
    return {
        "path": trust["path"],
        "certificate_count": len(trust["certificates"]),
        "spki_pins": list(trust["spki_pins"]),
        "certificates": [dict(item) for item in trust["certificates"]],
    }


def ssl_context_with_ca(trust: dict[str, Any] | None) -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    if trust:
        ctx.load_verify_locations(cadata=trust["pem"])
    return ctx
