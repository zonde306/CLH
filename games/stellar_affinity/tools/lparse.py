# -*- coding: utf-8 -*-
"""Lua 5.3 stripped bytecode table-literal evaluator for Stellar Affinity db_*.lua assets."""
import struct
from typing import Any


class LReader:
    def __init__(self, data: bytes) -> None:
        self.d = data
        self.p = 0
        for off in range(14, 20):
            if data[off:off + 8] == b'\x78\x56\x00\x00\x00\x00\x00\x00':
                self.p = off + 16
                break
        self.nup = self.u8()

    def u8(self) -> int:
        if self.p >= len(self.d):
            raise ValueError('eof u8')
        v = self.d[self.p]
        self.p += 1
        return v

    def u32(self) -> int:
        if self.p + 4 > len(self.d):
            raise ValueError('eof u32')
        v = int.from_bytes(self.d[self.p:self.p + 4], 'little')
        self.p += 4
        return v

    def i64(self) -> int:
        v = int.from_bytes(self.d[self.p:self.p + 8], 'little', signed=True)
        self.p += 8
        return v

    def f64(self) -> float:
        v = struct.unpack_from('<d', self.d, self.p)[0]
        self.p += 8
        return v

    def lstr(self) -> bytes | None:
        sz = self.u8()
        if sz == 0:
            return None
        if sz == 255:
            sz = self.u32()
        if self.p + sz - 1 > len(self.d):
            raise ValueError('eof lstr')
        s = self.d[self.p:self.p + sz - 1]
        self.p += sz - 1
        return s

    def func(self, depth: int = 0) -> dict[str, Any]:
        if depth > 60:
            raise ValueError('depth')
        self.lstr()
        self.u32()
        self.u32()
        self.u8()
        self.u8()
        ms = self.u8()
        nc = self.u32()
        code = list(struct.unpack_from('<%dI' % nc, self.d, self.p))
        self.p += 4 * nc
        nk = self.u32()
        ks: list[Any] = []
        for _ in range(nk):
            t = self.u8()
            if t == 0:
                ks.append(None)
            elif t == 1:
                ks.append(bool(self.u8()))
            elif t == 3:
                ks.append(self.f64())
            elif t == 0x13:
                ks.append(self.i64())
            elif t in (4, 0x14):
                ks.append(self.lstr())
            else:
                raise ValueError(f'unknown ktype {t:#x} at {self.p - 1}')
        nu = self.u32()
        ups = [(self.u8(), self.u8()) for _ in range(nu)]
        np2 = self.u32()
        protos = [self.func(depth + 1) for _ in range(np2)]
        nl = self.u32()
        self.p += 4 * nl
        nloc = self.u32()
        for _ in range(nloc):
            self.lstr()
            self.u32()
            self.u32()
        nun = self.u32()
        for _ in range(nun):
            self.lstr()
        return {'code': code, 'ks': ks, 'protos': protos, 'maxstack': ms, 'ups': ups}


def lua_int(x: Any) -> Any:
    if isinstance(x, float) and x.is_integer():
        return int(x)
    return x


def eval_table(fn: dict[str, Any]) -> dict[Any, Any]:
    code = fn['code']
    ks = fn['ks']
    regs: list[Any] = [None] * (max(fn['maxstack'], 8) + 16)
    pc = 0
    n = len(code)
    while pc < n:
        ins = code[pc]
        pc += 1
        op = ins & 0x3F
        a = (ins >> 6) & 0xFF
        c = (ins >> 14) & 0x1FF
        b = (ins >> 23) & 0x1FF
        bx = (ins >> 14) & 0x3FFFF

        def rk(x: int) -> Any:
            return ks[x - 256] if x & 256 else regs[x]

        if op == 0:
            regs[a] = regs[b]
        elif op == 1:
            regs[a] = ks[bx]
        elif op == 2:
            ax = code[pc] & 0x3FFFFFF
            regs[a] = ks[ax]
            pc += 1
        elif op == 3:
            regs[a] = b != 0
        elif op == 4:
            for i in range(a, a + b + 1):
                regs[i] = None
        elif op == 11:
            regs[a] = {}
        elif op == 10:
            regs[a][lua_int(rk(b))] = rk(c)
        elif op == 43:
            t = regs[a]
            for i in range(1, b + 1):
                t[i + (c - 1) * 50] = regs[a + i]
        elif op == 38:
            return regs[a]
        else:
            raise RuntimeError(f'unhandled op {op} at pc={pc - 1} A={a} B={b} C={c}')
    return regs[0]


def to_py(value: Any) -> Any:
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode('utf-8', 'replace')
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, dict):
        return {to_py(k): to_py(v) for k, v in value.items() if k is not None}
    return value
