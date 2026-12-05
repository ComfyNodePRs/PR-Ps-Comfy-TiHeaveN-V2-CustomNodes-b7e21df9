"""TiHeaveN image-sample card.

Composites a random 50% color wash and the word "PSCT" inside a supplied mask.
Pixels outside the mask are left untouched, so the result clearly demonstrates
that an image-to-image edit only changes the selected region.
"""

from __future__ import annotations

import colorsys
import os
import random

import numpy as np
import torch
from PIL import Image, ImageChops, ImageDraw, ImageFont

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
    values = []
    for value in color:
        v = value / 255.0
        values.append(v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4)
    return 0.2126 * values[0] + 0.7152 * values[1] + 0.0722 * values[2]


def _random_rgb(saturation: tuple[float, float], value: tuple[float, float]) -> tuple[int, int, int]:
    rgb = colorsys.hsv_to_rgb(random.random(), random.uniform(*saturation), random.uniform(*value))
    return tuple(max(0, min(255, int(round(channel * 255)))) for channel in rgb)


def _prepare_image(image: torch.Tensor) -> tuple[torch.Tensor, int, int, int]:
    if image.ndim == 3:
        image = image.unsqueeze(0)
    if image.ndim != 4:
        raise ValueError("image must have shape [B, H, W, C]")
    if image.shape[-1] == 1:
        image = image.repeat(1, 1, 1, 3)
    elif image.shape[-1] > 3:
        image = image[..., :3]
    return image, int(image.shape[0]), int(image.shape[1]), int(image.shape[2])


def _prepare_mask(mask: torch.Tensor, batch: int, height: int, width: int) -> torch.Tensor:
    if mask.ndim == 2:
        mask = mask.unsqueeze(0)
    if mask.ndim == 4:
        mask = mask[:, 0] if mask.shape[1] == 1 else mask.mean(dim=1)
    if mask.ndim != 3:
        raise ValueError("mask must have shape [B, H, W]")
    if mask.shape[-2:] != (height, width):
        mask = torch.nn.functional.interpolate(
            mask.unsqueeze(1),
            size=(height, width),
            mode="bilinear",
            align_corners=False,
        ).squeeze(1)
    if mask.shape[0] == 1 and batch > 1:
        mask = mask.expand(batch, -1, -1)
    elif mask.shape[0] != batch:
        mask = mask[:batch] if mask.shape[0] > batch else mask[-1:].expand(batch, -1, -1)
    return mask.clamp(0, 1)


def _mask_image(mask: np.ndarray) -> Image.Image:
    return Image.fromarray(np.clip(mask * 255.0, 0, 255).astype(np.uint8), mode="L")


def _choose_text(bbox: tuple[int, int, int, int], draw: ImageDraw.ImageDraw):
    """Pick a random size that fits, then a random position inside the mask bbox."""
    x0, y0, x1, y1 = bbox
    box_w, box_h = max(1, x1 - x0), max(1, y1 - y0)
    best = None
    for candidate in range(max(8, int(min(box_w, box_h) * 0.55)), 7, -1):
        font = _load_font(candidate)
        stroke = max(1, candidate // 14)
        left, top, right, bottom = draw.textbbox((0, 0), "PSCT", font=font, stroke_width=stroke)
        text_w = right - left
        text_h = bottom - top
        if text_w + 8 <= box_w and text_h + 8 <= box_h:
            best = (candidate, font, stroke, text_w, text_h, left, top)
            break
    if best is None:
        candidate = 8
        font = _load_font(candidate)
        stroke = 1
        left, top, right, bottom = draw.textbbox((0, 0), "PSCT", font=font, stroke_width=stroke)
        best = (candidate, font, stroke, right - left, bottom - top, left, top)

    max_size, max_font, max_stroke, max_w, max_h, left, top = best
    chosen = random.randint(max(8, int(max_size * 0.55)), max_size)
    font = _load_font(chosen)
    stroke = max(1, chosen // 14)
    left, top, right, bottom = draw.textbbox((0, 0), "PSCT", font=font, stroke_width=stroke)
    text_w, text_h = right - left, bottom - top
    px = random.randint(x0 + 4, max(x0 + 4, x1 - text_w - 4))
    py = random.randint(y0 + 4, max(y0 + 4, y1 - text_h - 4))
    return font, stroke, (px - left, py - top), text_w, text_h


def _render_one(image: np.ndarray, mask: np.ndarray) -> Image.Image:
    height, width = image.shape[:2]
    base = Image.fromarray(np.clip(image * 255.0, 0, 255).astype(np.uint8), mode="RGB").convert("RGBA")
    mask_image = _mask_image(mask)
    selected = mask > 0.02
    if not selected.any():
        return base.convert("RGB")

    rows = np.any(selected, axis=1)
    cols = np.any(selected, axis=0)
    y0, y1 = int(np.argmax(rows)), int(len(rows) - np.argmax(rows[::-1]))
    x0, x1 = int(np.argmax(cols)), int(len(cols) - np.argmax(cols[::-1]))
    overlay_color = _random_rgb((0.72, 1.0), (0.72, 1.0))
    overlay = Image.new("RGBA", (width, height), (*overlay_color, 128))
    # Keep the wash at 50% opacity and limit it to the actual mask.
    overlay.putalpha(mask_image.point(lambda value: int(round(value * 0.5))))
    base = Image.alpha_composite(base, overlay)

    text_color = _random_rgb((0.72, 1.0), (0.80, 1.0))
    stroke_color = (0, 0, 0) if _luminance(text_color) > 0.45 else (255, 255, 255)
    text_layer = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(text_layer)
    font, stroke, position, _, _ = _choose_text(
        (int(x0), int(y0), int(x1), int(y1)), draw
    )
    draw.text(
        position,
        "PSCT",
        font=font,
        fill=(*text_color, 255),
        stroke_width=stroke,
        stroke_fill=(*stroke_color, 255),
    )
    text_layer.putalpha(ImageChops.multiply(text_layer.getchannel("A"), mask_image))
    return Image.alpha_composite(base, text_layer).convert("RGB")


class TiHeaveNImageSampleCard:
    """Paint a 50% random color wash and a PSCT label inside a mask."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE",),
                "mask": ("MASK",),
            },
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("image",)
    FUNCTION = "render"
    CATEGORY = "TiHeaveN/示例"
    DESCRIPTION = "在 mask 区域内叠加 50% 随机颜色并写入 PSCT，选区外保持原图；用于图生图流程测试。"

    @classmethod
    def IS_CHANGED(cls, image, mask):
        return float("nan")

    def render(self, image, mask):
        image, batch, height, width = _prepare_image(image)
        mask = _prepare_mask(mask, batch, height, width)
        result = []
        for index in range(batch):
            image_np = image[index].detach().cpu().numpy()
            mask_np = mask[index].detach().cpu().numpy()
            result.append(
                np.asarray(_render_one(image_np, mask_np), dtype=np.float32) / 255.0
            )
        return (torch.from_numpy(np.stack(result, axis=0)),)


NODE_CLASS_MAPPINGS = {"TiHeaveNImageSampleCard": TiHeaveNImageSampleCard}
NODE_DISPLAY_NAME_MAPPINGS = {"TiHeaveNImageSampleCard": "TiHeaveN图生图示例卡"}
