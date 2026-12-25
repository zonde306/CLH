#!/usr/bin/env python3
"""Parse Unity Addressables binary catalog (magic 0x0DE38942) into {assetKey: [bundleFileName, ...]}.

Usage:
  python games/siprj/python/parse_catalog.py <catalog.bin> <out.json>

Pure stdlib (struct/json/sys). Used by syncFullCatalog to refresh bundle mappings on game updates
without requiring UnityPy or the full game client.
"""
import json
import struct
import sys


class BinaryCatalog:
    def __init__(self, path: str):
        with open(path, 'rb') as f:
            self.buf = f.read()
        self.n = len(self.buf)
        h = struct.unpack_from('<8I', self.buf, 0)
        if h[0] != 0x0DE38942:
            raise ValueError(f'not an Addressables binary catalog (magic {h[0]:#x})')
        self.keys_off = h[2]
        self.kcount = struct.unpack_from('<I', self.buf, self.keys_off - 4)[0] // 8
        self._sc = {}
        self._lc = {}

    def u32(self, o: int) -> int:
        return struct.unpack_from('<I', self.buf, o)[0]

    def auto_str(self, sid: int) -> str:
        off = sid & 0x3FFFFFFF
        if off < 4 or off > self.n:
            return ''
        ln = self.u32(off - 4)
        if ln > 100000 or off + ln > self.n:
            return ''
        if sid & 0x80000000:
            return self.buf[off:off + ln].decode('utf-16-le', 'replace')
        return self.buf[off:off + ln].decode('utf-8', 'replace')

    def rstr(self, sid: int, sep: int = 0) -> str:
        if sid == 0xFFFFFFFF or sid == 0:
            return ''
        k = (sid, sep)
        if k in self._sc:
            return self._sc[k]
        if sid & 0x40000000:
            parts = []
            nxt = sid
            cnt = 0
            while nxt != 0xFFFFFFFF and cnt < 50:
                o = nxt & 0x3FFFFFFF
                if o + 8 > self.n:
                    break
                so, nxt = struct.unpack_from('<II', self.buf, o)
                parts.append(self.auto_str(so))
                cnt += 1
            parts.reverse()
            s = (chr(sep) if sep else '').join(parts)
        else:
            s = self.auto_str(sid)
        if len(self._sc) < 500000:
            self._sc[k] = s
        return s

    def key_str(self, koff: int) -> str:
        _, oid = struct.unpack_from('<II', self.buf, koff)
        if oid == 0xFFFFFFFF or oid + 8 > self.n:
            return ''
        string_id = self.u32(oid)
        sep = struct.unpack_from('<H', self.buf, oid + 4)[0]
        return self.rstr(string_id, sep)

    def loc(self, lo: int):
        if lo in self._lc:
            return self._lc[lo]
        pk, iid, prov, dep, _, _, _ = struct.unpack_from('<7I', self.buf, lo)
        res = (self.rstr(pk, ord('/')), self.rstr(iid, ord('/')), self.rstr(prov, ord('.')), dep)
        self._lc[lo] = res
        return res

    @staticmethod
    def bundle_name_of(pk: str, iid: str) -> str:
        if pk.endswith('.bundle'):
            return pk
        head = iid.split('/', 1)[0]
        return head if head.endswith('.bundle') else ''

    def loc_bundles(self, lo: int):
        burls = []
        try:
            pk, iid, _, dep = self.loc(lo)
        except Exception:
            return burls
        bn = self.bundle_name_of(pk, iid)
        if bn:
            burls.append(bn)
        if dep != 0xFFFFFFFF and 0 < dep < self.n:
            dc = self.u32(dep - 4) // 4
            if dc < 5000 and dep + dc * 4 <= self.n:
                for bo in struct.unpack_from(f'<{dc}I', self.buf, dep):
                    if bo < self.n - 28:
                        try:
                            dpk, diid, _, _ = self.loc(bo)
                            dbn = self.bundle_name_of(dpk, diid)
                            if dbn:
                                burls.append(dbn)
                        except Exception:
                            pass
        return burls


def parse_catalog_to_key_bundles(path: str) -> dict:
    c = BinaryCatalog(path)
    out = {}
    # Each key record at keys_off + 8*i is (koff, lso): lso points to a count-prefixed u32 array
    # of location struct offsets (lo).
    for i in range(c.kcount):
        koff, lso = struct.unpack_from('<II', c.buf, c.keys_off + i * 8)
        if not (0 < koff < c.n - 8 and 0 < lso < c.n - 4):
            continue
        key = c.key_str(koff)
        if not key or key.endswith('.bundle'):
            continue
        cnt = c.u32(lso - 4) // 4
        if cnt > 10000 or lso + cnt * 4 > c.n:
            continue
        offs = struct.unpack_from(f'<{cnt}I', c.buf, lso) if cnt else ()
        bset = set()
        for lo in offs:
            if 0 < lo < c.n - 28:
                bset.update(c.loc_bundles(lo))
        bs = sorted(bset)
        if bs:
            out[key] = sorted(set(out.get(key, [])) | set(bs))
    return out


def main():
    if len(sys.argv) < 3:
        print('usage: parse_catalog.py <catalog.bin> <out.json>', file=sys.stderr)
        sys.exit(2)
    res = parse_catalog_to_key_bundles(sys.argv[1])
    with open(sys.argv[2], 'w', encoding='utf-8') as f:
        json.dump(res, f, ensure_ascii=False, separators=(',', ':'))
    print(f'keys: {len(res)} -> {sys.argv[2]}')


if __name__ == '__main__':
    main()
