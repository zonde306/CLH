# -*- coding: utf-8 -*-
"""Minimal Lua table-literal parser for plaintext ja_*.lua translation tables."""
import re
from typing import Any

TOKEN_RE = re.compile(
    r'\s+|--\[\[.*?\]\]|--[^\n]*'
    r'|("(?:\\[\s\S]|[^"\\])*"|\'(?:\\[\s\S]|[^\'\\])*\')'
    r'|(-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)'
    r'|(\{\}|\[\]|[{}\[\]=,;()])'
    r'|([A-Za-z_][A-Za-z0-9_]*)',
    re.S,
)

ESCAPES = {'a': 7, 'b': 8, 'f': 12, 'n': 10, 'r': 13, 't': 9, 'v': 11, '\\': 92, '"': 34, "'": 39}


def decode_lua_string(raw: str) -> str:
    body = raw[1:-1]
    out = bytearray()
    i = 0
    n = len(body)
    while i < n:
        ch = body[i]
        if ch != '\\':
            out.extend(ch.encode('utf-8'))
            i += 1
            continue
        i += 1
        if i >= n:
            break
        esc = body[i]
        if esc.isdigit():
            digits = esc
            i += 1
            while i < n and len(digits) < 3 and body[i].isdigit():
                digits += body[i]
                i += 1
            out.append(int(digits) & 0xFF)
        elif esc in ESCAPES:
            out.append(ESCAPES[esc])
            i += 1
        elif esc == 'z':
            i += 1
            while i < n and body[i].isspace():
                i += 1
        elif esc in ('\r', '\n'):
            out.append(10)
            if esc == '\r' and i + 1 < n and body[i + 1] == '\n':
                i += 1
            i += 1
        else:
            out.extend(esc.encode('utf-8'))
            i += 1
    return out.decode('utf-8', 'replace')


def _tokens(text: str):
    pos = 0
    length = len(text)
    while pos < length:
        m = TOKEN_RE.match(text, pos)
        if not m:
            raise ValueError(f'Unexpected Lua syntax at {pos}: {text[pos:pos+40]!r}')
        pos = m.end()
        if m.start() < pos and (text[m.start()].isspace() or text[m.start():m.start() + 2] == '--'):
            continue
        if m.group(1):
            yield ('str', m.group(1))
        elif m.group(2):
            yield ('num', m.group(2))
        elif m.group(3):
            yield ('punc', m.group(3))
        else:
            yield ('ident', m.group(4))


def parse_lua_table_literal(text: str) -> Any:
    it = iter(_tokens(text))
    cur: list[Any] = [None]

    def advance():
        cur[0] = next(it, None)

    advance()

    def parse_value():
        tok = cur[0]
        if tok is None:
            raise ValueError('Unexpected EOF')
        kind, val = tok
        if kind == 'str':
            advance()
            return decode_lua_string(val)
        if kind == 'num':
            advance()
            f = float(val)
            return int(f) if f.is_integer() else f
        if kind == 'ident':
            advance()
            if val == 'true':
                return True
            if val == 'false':
                return False
            if val == 'nil':
                return None
            raise ValueError(f'Unexpected identifier {val}')
        if kind == 'punc' and val == '{':
            advance()
            result = {}
            arr_idx = 1
            while cur[0] is not None and cur[0][1] != '}':
                tok = cur[0]
                if tok[0] == 'punc' and tok[1] == '[':
                    advance()
                    key = parse_value()
                    if cur[0] and cur[0][1] == ']':
                        advance()
                    else:
                        raise ValueError('Expected ]')
                    if cur[0] and cur[0][1] == '=':
                        advance()
                    result[key] = parse_value()
                elif tok[0] == 'ident':
                    # Peek ahead: ident = value or positional identifier
                    save = cur[0]
                    advance()
                    if cur[0] and cur[0][1] == '=':
                        advance()
                        result[save[1]] = parse_value()
                    else:
                        raise ValueError(f'Unsupported bare identifier in table: {save[1]}')
                else:
                    result[arr_idx] = parse_value()
                    arr_idx += 1
                if cur[0] and cur[0][1] in (',', ';'):
                    advance()
            if not (cur[0] and cur[0][1] == '}'):
                raise ValueError('Unclosed table')
            advance()
            return result
        raise ValueError(f'Unexpected token {tok}')

    return parse_value()


def parse_lua_file(path: str) -> dict:
    try:
        with open(path, 'r', encoding='utf-8') as f:
            text = f.read()
    except OSError as exc:
        raise RuntimeError(f'读取 Lua 文件失败 {path}: {exc}') from exc
    eq = text.index('=')
    result = parse_lua_table_literal(text[eq + 1:])
    return result if isinstance(result, dict) else {}
