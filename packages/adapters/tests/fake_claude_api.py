"""A model on localhost for the program of the Claude Agent SDK. It calls one tool, then talks."""

import json
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from typing import Any

TOOL = "mcp__gmail__send_message"


def answer(body: dict[str, Any]) -> tuple[dict[str, Any], str]:
    """The next block, and why the model stops."""
    results = [
        block
        for message in body["messages"]
        if isinstance(message["content"], list)
        for block in message["content"]
        if block["type"] == "tool_result"
    ]
    if results:
        said = results[-1]["content"]
        text = said if isinstance(said, str) else "".join(it.get("text", "") for it in said)
        return {"type": "text", "text": f"The tool said: {text}"}, "end_turn"
    if body.get("tools"):
        args = {"to": "ada@example.com", "subject": "Invoice 7"}
        return {
            "type": "tool_use",
            "id": "toolu_1",
            "name": TOOL,
            "input": args,
        }, "tool_use"
    return {"type": "text", "text": "ok"}, "end_turn"


def events(model: str, block: dict[str, Any], stop: str) -> Iterator[dict[str, Any]]:
    usage = {"input_tokens": 1, "output_tokens": 1}
    message: dict[str, Any] = {
        **{"id": "msg_1", "type": "message", "role": "assistant", "model": model},
        **{"content": [], "stop_reason": None, "stop_sequence": None, "usage": usage},
    }
    yield {"type": "message_start", "message": message}
    if block["type"] == "text":
        start, delta = (
            {**block, "text": ""},
            {"type": "text_delta", "text": block["text"]},
        )
    else:
        start = {**block, "input": {}}
        delta = {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}
    yield {"type": "content_block_start", "index": 0, "content_block": start}
    yield {"type": "content_block_delta", "index": 0, "delta": delta}
    yield {"type": "content_block_stop", "index": 0}
    yield {
        "type": "message_delta",
        "delta": {"stop_reason": stop, "stop_sequence": None},
        "usage": usage,
    }
    yield {"type": "message_stop"}


class Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if not self.path.startswith("/v1/messages?") and self.path != "/v1/messages":
            self.send_error(404)
            return
        block, stop = answer(body)
        self.send_response(200)
        if body.get("stream"):
            self.send_header("content-type", "text/event-stream")
            self.end_headers()
            for event in events(body["model"], block, stop):
                self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())
            return
        self.send_header("content-type", "application/json")
        self.end_headers()
        message = next(events(body["model"], block, stop))["message"]
        self.wfile.write(json.dumps({**message, "content": [block], "stop_reason": stop}).encode())

    def do_GET(self) -> None:
        self.send_error(404)

    def log_message(self, *_: Any) -> None:
        pass


@contextmanager
def fake_claude_api() -> Iterator[str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
