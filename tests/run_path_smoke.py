"""运行链路冒烟测试：验证「提交 prompt → 执行 → 通过 websocket 拿回 PNG」这一整条路。

用一个零模型依赖的最小图（LoadImage → SaveImageWebsocket），只要 ComfyUI 在跑就能测。

用法：
    python tests/run_path_smoke.py [--server http://127.0.0.1:8188] [--image example.png]
"""

import argparse
import asyncio
import json
import sys
import uuid

import aiohttp

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def find_image(server):
    """从 /object_info/LoadImage 里挑一张真实存在的输入图片。"""
    return None


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", default="http://127.0.0.1:8188")
    parser.add_argument("--image", default=None)
    args = parser.parse_args()
    server = args.server.rstrip("/")

    client_id = f"psv2-smoke-{uuid.uuid4()}"
    failures = []

    def check(condition, message):
        print(("  ok   " if condition else "  FAIL ") + message)
        if not condition:
            failures.append(message)

    async with aiohttp.ClientSession() as session:
        info = await (await session.get(f"{server}/object_info/LoadImage")).json()
        images = info["LoadImage"]["input"]["required"]["image"][0]
        image = args.image or (images[0] if images else None)
        check(bool(image), f"找到可用的输入图片：{image}")

        prompt = {
            "1": {"class_type": "LoadImage", "inputs": {"image": image}},
            "2": {"class_type": "SaveImageWebsocket", "inputs": {"images": ["1", 0]}},
        }

        frames = []
        prompt_id = None
        done = asyncio.Event()

        async with session.ws_connect(f"{server}/ws?clientId={client_id}", heartbeat=30) as ws:
            response = await session.post(
                f"{server}/prompt",
                json={"prompt": prompt, "client_id": client_id},
            )
            payload = await response.json()
            check(response.status == 200, f"prompt 被接受（HTTP {response.status}）")
            if response.status != 200:
                print(json.dumps(payload, ensure_ascii=False)[:600])
                return 1
            prompt_id = payload.get("prompt_id")
            check(bool(prompt_id), "拿到 prompt_id")

            output_node = "2"  # SaveImageWebsocket 的节点 id
            while True:
                message = await asyncio.wait_for(ws.receive(), timeout=120)
                if message.type == aiohttp.WSMsgType.BINARY:
                    # 「executing」里给的是节点 id，不是 class_type
                    if node_id == output_node:
                        frames.append(message.data)
                    continue
                if message.type != aiohttp.WSMsgType.TEXT:
                    break
                data = json.loads(message.data)
                if data.get("type") == "executing" and data.get("data", {}).get("prompt_id") == prompt_id:
                    if data["data"].get("node") is None:
                        break
                    node_id = str(data["data"]["node"])
                elif data.get("type") == "execution_error" and data.get("data", {}).get("prompt_id") == prompt_id:
                    print("  执行错误:", data["data"].get("exception_message"))
                    break

    check(len(frames) >= 1, f"通过 websocket 收到 {len(frames)} 帧图像")
    if frames:
        header, body = frames[0][:8], frames[0][8:]
        check(header[:4] == b"\x00\x00\x00\x01", f"帧头类型为 PNG（{header.hex()}）")
        check(body[:8] == PNG_MAGIC, "帧内容是合法 PNG")

    print()
    if failures:
        print(f"失败 {len(failures)} 项")
        return 1
    print("运行链路冒烟测试全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
