"""Public Gemini Share RPC reader (no account or browser session)."""
import json
import os
import re
from urllib.parse import urlencode, urlparse
from urllib.request import HTTPRedirectHandler, HTTPSHandler, ProxyHandler, Request, build_opener

import share

HOST = "gemini.google.com"
RPC = "ujx1Bf"
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


def share_id(url):
    u = urlparse(url)
    if u.scheme != "https" or u.username or u.password or u.port not in (None, 443):
        return None
    pattern = {
        HOST: r"/share/([A-Za-z0-9_-]+)/?",
        "share.gemini.google": r"/([A-Za-z0-9_-]+)/?",
        "g.co": r"/gemini/share/([A-Za-z0-9_-]+)/?",
    }.get(u.hostname)
    match = re.fullmatch(pattern, u.path) if pattern else None
    return match[1] if match else None


class ShareRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if req.get_method() != "GET" or not share_id(newurl):
            raise ValueError("Unexpected Gemini Share redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def opener():
    handlers = [ShareRedirect(), HTTPSHandler(context=share.ssl_context())]
    if os.environ.get("CCM_CONVERSATION_PROXY_MODE") == "direct":
        handlers.append(ProxyHandler({}))
    return build_opener(*handlers)


def canonical_url(url):
    sid = share_id(url)
    if not sid:
        raise ValueError("Invalid Gemini Share URL")
    if urlparse(url).hostname != HOST:
        with opener().open(Request(url, headers={"User-Agent": USER_AGENT}), timeout=30) as response:
            final = response.geturl()
        if urlparse(final).hostname != HOST or not share_id(final):
            raise ValueError("Gemini short link did not resolve to a public conversation")
        sid = share_id(final)
    return f"https://{HOST}/share/{sid}"


def decode_rpc(body):
    for line in body.split("\n"):
        if not line.startswith("["):
            continue
        for row in json.loads(line):
            if isinstance(row, list) and row[:2] == ["wrb.fr", RPC] and isinstance(at(row, 2), str):
                return json.loads(row[2])
    raise ValueError("Gemini Share is inaccessible or returned no conversation")


def fetch(url):
    sid = share_id(url)
    if urlparse(url).hostname != HOST or not sid:
        raise ValueError("Expected canonical Gemini Share URL")
    query = urlencode({"rpcids": RPC, "source-path": "/share/" + sid, "hl": "en", "rt": "c"})
    data = urlencode({"f.req": json.dumps([[[RPC, json.dumps([None, sid, [4]]), None, "generic"]]])}).encode()
    request = Request(f"https://{HOST}/_/BardChatUi/data/batchexecute?{query}", data=data,
                      headers={"User-Agent": USER_AGENT, "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                               "Origin": f"https://{HOST}", "Referer": url})
    with opener().open(request, timeout=60) as response:
        return decode_rpc(response.read().decode("utf-8"))


def at(value, *indexes):
    for index in indexes:
        if not isinstance(value, list) or len(value) <= index:
            return None
        value = value[index]
    return value


def parse(payload, expected_id):
    snapshot = at(payload, 0)
    turns = at(snapshot, 1)
    if at(snapshot, 3) != expected_id or not isinstance(turns, list) or not turns:
        raise ValueError("Gemini Share has no supported conversation snapshot")
    # The public RPC supplies a timestamp for each turn, rather than each message.
    def timestamp(turn):
        value = at(turn, 4)
        return tuple(value) if isinstance(value, list) and len(value) == 2 and all(type(v) is int for v in value) else None
    if all(timestamp(turn) is not None for turn in turns):
        turns = sorted(turns, key=timestamp)
    records = []
    for turn in turns:
        tid = at(turn, 0, 1)
        prompt = at(turn, 2, 0, 0)
        choices = at(turn, 3, 0)
        selected = at(turn, 3, 3)
        if not isinstance(tid, str) or not isinstance(prompt, str) or not isinstance(choices, list):
            raise ValueError("Unsupported Gemini Share turn")
        answer = next((choice for choice in choices if at(choice, 0) == selected), None)
        parts = at(answer, 1)
        if not isinstance(selected, str) or not isinstance(answer, list) or len(answer) < 2:
            raise ValueError("Unsupported Gemini Share answer")
        if parts is None:
            # The public snapshot retains the selected answer ID but omits its body.
            answer_record = {"id": selected, "turn_id": tid, "role": "assistant",
                             "type": "missing_answer", "text": "[Answer omitted by the original Gemini share]"}
        elif isinstance(parts, list) and all(isinstance(part, str) for part in parts):
            answer_record = {"id": selected, "turn_id": tid, "role": "assistant",
                             "type": "message", "text": "\n".join(parts)}
        else:
            raise ValueError("Unsupported Gemini Share answer")
        records.extend([
            {"id": tid + ":user", "turn_id": tid, "role": "user", "type": "message", "text": prompt},
            answer_record,
        ])
    title = at(snapshot, 2, 1)
    return title if isinstance(title, str) and title else "Gemini shared conversation", records
