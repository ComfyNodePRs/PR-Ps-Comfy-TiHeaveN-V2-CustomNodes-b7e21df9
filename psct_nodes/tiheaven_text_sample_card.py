"""TiHeaveN text sample card.

Turns a LATENT into a random placeholder image with the supplied text and a
timestamp. The latent is not decoded; its spatial dimensions are used for the
output canvas (8 pixels per latent pixel), which makes this node useful as a
text-to-image sample generator without loading a model.
"""

from __future__ import annotations

import colorsys
import datetime as _dt
import os
import random
import re

import numpy as np
import torch
from PIL import Image, ImageDraw, ImageFont

FONT_CANDIDATES = (
    r"C:\Windows\Fonts\msyhbd.ttc",
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\simhei.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
)


def _font_path() -> str | None:
    for candidate in FONT_CANDIDATES:
        if os.path.isfile(candidate):
            return candidate
    return None


def _load_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    path = _font_path()
    if path:
        try:
            return ImageFont.truetype(path, size=size)
        except OSError:
            pass
    return ImageFont.load_default()


def _luminance(color: tuple[int, int, int]) -> float:
    channels = []
    for value in color:
        v = value / 255.0
        channels.append(v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4)
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]


def _contrast(a: tuple[int, int, int], b: tuple[int, int, int]) -> float:
    light, dark = sorted((_luminance(a), _luminance(b)), reverse=True)
    return (light + 0.05) / (dark + 0.05)


def _random_background() -> tuple[int, int, int]:
    hue = random.random()
    saturation = random.uniform(0.22, 0.62)
    value = random.uniform(0.32, 0.82)
    rgb = colorsys.hsv_to_rgb(hue, saturation, value)
    return tuple(max(0, min(255, int(round(channel * 255)))) for channel in rgb)


def _random_text_color(background: tuple[int, int, int]) -> tuple[int, int, int]:
    bg_luma = _luminance(background)
    for _ in range(80):
        hue = random.random()
        saturation = random.uniform(0.65, 1.0)
        value = random.uniform(0.08, 0.42) if bg_luma > 0.45 else random.uniform(0.78, 1.0)
        rgb = colorsys.hsv_to_rgb(hue, saturation, value)
        color = tuple(max(0, min(255, int(round(channel * 255)))) for channel in rgb)
        if _contrast(color, background) >= 4.5:
            return color
    return (255, 255, 255) if bg_luma < 0.45 else (0, 0, 0)


def _wrap_text(text: str, font: ImageFont.ImageFont, draw: ImageDraw.ImageDraw, max_width: int) -> list[str]:
    lines: list[str] = []
    for paragraph in (text or "").splitlines() or [""]:
        if not paragraph:
            lines.append("")
            continue
        line = ""
        for token in re.findall(r"\S+|\s+", paragraph):
            if token.isspace():
                continue
            candidate = f"{line} {token}".strip() if line else token
            if draw.textlength(candidate, font=font) <= max_width:
                line = candidate
                continue
            if line:
                lines.append(line)
                line = ""
            # A single long token (for example, unspaced Chinese text) needs
            # character-level splitting; normal words stay intact.
            if draw.textlength(token, font=font) <= max_width:
                line = token
                continue
            current = ""
            for char in token:
                if current and draw.textlength(current + char, font=font) > max_width:
                    lines.append(current)
                    current = char
                else:
                    current += char
            line = current
        if line:
            lines.append(line)
    return lines or [""]


def _layout(
    text: str,
    draw: ImageDraw.ImageDraw,
    width: int,
    height: int,
    max_width: int,
    max_height: int,
) -> tuple[ImageFont.ImageFont, list[str], int, int, ImageFont.ImageFont, int]:
    """Find the largest font that keeps the text and timestamp inside the card.

    Explicit line breaks are preserved first. If a line is too long at every
    usable size, fall back to word/character wrapping so the text still fits.
    """
    start = max(8, int(min(width, height) * 0.085))
    explicit_lines = (text or "").splitlines() or [""]

    for size in range(start, 10, -1):
        font = _load_font(size)
        lines = explicit_lines
        ascent, descent = font.getmetrics()
        line_height = max(1, ascent + descent)
        gap = max(8, int(size * 0.55))
        stamp_size = max(11, int(size * 0.42))
        stamp_font = _load_font(stamp_size)
        stamp_ascent, stamp_descent = stamp_font.getmetrics()
        stamp_height = max(1, stamp_ascent + stamp_descent)
        block_width = max((int(draw.textlength(line, font=font)) for line in lines), default=0)
        block_height = line_height * len(lines) + gap + stamp_height
        if block_width <= max_width and block_height <= max_height:
            return font, lines, line_height, gap, stamp_font, block_height

    for size in range(start, 7, -1):
        font = _load_font(size)
        lines = _wrap_text(text, font, draw, max_width)
        ascent, descent = font.getmetrics()
        line_height = max(1, ascent + descent)
        gap = max(8, int(size * 0.55))
        stamp_size = max(11, int(size * 0.42))
        stamp_font = _load_font(stamp_size)
        stamp_ascent, stamp_descent = stamp_font.getmetrics()
        stamp_height = max(1, stamp_ascent + stamp_descent)
        block_width = max((int(draw.textlength(line, font=font)) for line in lines), default=0)
        block_height = line_height * len(lines) + gap + stamp_height
        if block_width <= max_width and block_height <= max_height:
            return font, lines, line_height, gap, stamp_font, block_height
    # Last resort: use the smallest configured font and clip the block safely.
    font = _load_font(8)
    lines = _wrap_text(text, font, draw, max_width)
    ascent, descent = font.getmetrics()
    line_height = max(1, ascent + descent)
    gap = 8
    stamp_font = _load_font(11)
    stamp_ascent, stamp_descent = stamp_font.getmetrics()
    stamp_height = max(1, stamp_ascent + stamp_descent)
    block_height = line_height * len(lines) + gap + stamp_height
    return font, lines, line_height, gap, stamp_font, block_height



def _render_one(text: str, width: int, height: int) -> Image.Image:
    background = _random_background()
    text_color = _random_text_color(background)
    shadow_color = (255, 255, 255, 70) if _luminance(text_color) < 0.45 else (0, 0, 0, 90)

    image = Image.new("RGB", (width, height), background)
    overlay = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    margin = max(12, int(min(width, height) * 0.07))
    max_width = max(8, width - margin * 2)
    max_height = max(8, int(height * 0.78))
    font, lines, line_height, gap, stamp_font, block_height = _layout(
        text, draw, width, height, max_width, max_height
    )

    block_width = max((int(draw.textlength(line, font=font)) for line in lines), default=0)
    stamp = _dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    stamp_width = int(draw.textlength(stamp, font=stamp_font))
    block_width = max(block_width, stamp_width)
    min_x = margin
    max_x = max(min_x, width - block_width - margin)
    min_y = margin
    max_y = max(min_y, height - block_height - margin)
    x = random.randint(min_x, max_x)
    y = random.randint(min_y, max_y)

    stroke_width = max(1, int(font.size * 0.035)) if hasattr(font, "size") else 1
    shadow_offset = max(1, stroke_width)
    for index, line in enumerate(lines):
        line_y = y + index * line_height
        draw.text(
            (x + shadow_offset, line_y + shadow_offset),
            line,
            font=font,
            fill=shadow_color,
            stroke_width=stroke_width,
            stroke_fill=shadow_color,
        )
        draw.text(
            (x, line_y),
            line,
            font=font,
            fill=(*text_color, 255),
            stroke_width=stroke_width,
            stroke_fill=shadow_color,
        )

    stamp_y = y + line_height * len(lines) + gap
    draw.text(
        (x, stamp_y),
        stamp,
        font=stamp_font,
        fill=(*text_color, 235),
        stroke_width=max(1, stroke_width - 1),
        stroke_fill=shadow_color,
    )
    return Image.alpha_composite(image.convert("RGBA"), overlay).convert("RGB")


def _latent_samples(latent) -> torch.Tensor:
    if isinstance(latent, dict):
        samples = latent.get("samples")
    else:
        samples = latent
    if not isinstance(samples, torch.Tensor) or samples.ndim < 3:
        raise ValueError("latent must contain a tensor with shape [B, C, H, W]")
    return samples


def _latent_dimensions(samples: torch.Tensor) -> tuple[int, int]:
    shape = tuple(samples.shape)
    if len(shape) == 3:
        height, width = int(shape[-2]), int(shape[-1])
    elif len(shape) >= 4:
        height, width = int(shape[-2]), int(shape[-1])
    else:
        raise ValueError("latent must contain a tensor with shape [B, C, H, W]")
    return max(1, width * 8), max(1, height * 8)


class TiHeaveNTextSampleCard:
    """Create a readable text card from a latent's dimensions."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "latent": ("LATENT",),
                "text": (
                    "STRING",
                    {
                        "multiline": True,
                        "default": (
                            "文生图示例：把当前节点用真实生图流程替换即可\n"
                            "文生圖示例：把當前節點用真實生圖流程替換即可\n"
                            "Text-to-image sample: replace this node with a real image-generation workflow."
                        ),
                    },
                ),
            },
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("image",)
    FUNCTION = "render"
    CATEGORY = "TiHeaveN/示例"
    DESCRIPTION = "把 latent 尺寸变成随机背景的文字示例卡，附带当前时间；适合文生图流程测试。"

    @classmethod
    def IS_CHANGED(cls, latent, text):
        # The card contains random colors, position and a fresh timestamp, so it
        # must run on every queue instead of being reused from ComfyUI's cache.
        return float("nan")

    def render(self, latent, text):
        samples = _latent_samples(latent)
        width, height = _latent_dimensions(samples)
        batch = int(samples.shape[0]) if samples.ndim >= 4 else 1
        images = [np.asarray(_render_one(str(text), width, height), dtype=np.float32) / 255.0 for _ in range(batch)]
        return (torch.from_numpy(np.stack(images, axis=0)),)


NODE_CLASS_MAPPINGS = {"TiHeaveNTextSampleCard": TiHeaveNTextSampleCard}
NODE_DISPLAY_NAME_MAPPINGS = {"TiHeaveNTextSampleCard": "TiHeaveN文生图示例卡"}
