"""缩略图生成：把 input 目录里的图片压成小尺寸 JPEG，供 PS 插件显示选区预览。"""

import io

from PIL import Image

MAX_SIDE = 512
JPEG_QUALITY = 90


def _flatten_rgba(image):
    gray_value = 50
    opacity_ratio = 0.25
    background = Image.new("RGB", image.size, (gray_value, gray_value, gray_value))
    rgb = image.convert("RGB")
    alpha = image.split()[3]

    def _mask(value):
        if value == 255:
            return 255
        return int((255 - value) * opacity_ratio)

    return Image.composite(rgb, background, alpha.point(_mask))


def _flatten_grayscale(image):
    gray_value = 100
    rgb = Image.new("RGB", image.size, (gray_value, gray_value, gray_value))
    white = Image.new("RGB", image.size, (255, 255, 255))
    alpha = image.split()[1] if image.mode == "LA" else image
    rgb.paste(white, mask=alpha)
    return rgb


def _fit_size(width, height):
    if width >= height:
        new_width = MAX_SIDE
        new_height = max(1, int(height / width * MAX_SIDE))
    else:
        new_height = MAX_SIDE
        new_width = max(1, int(width / height * MAX_SIDE))
    return new_width, new_height


def render_thumbnail(path):
    """返回 JPEG 字节流。"""
    with Image.open(path) as image:
        exif = image.info.get("exif", b"")
        if image.mode == "RGBA":
            processed = _flatten_rgba(image)
        elif image.mode in ("L", "LA"):
            processed = _flatten_grayscale(image)
        else:
            processed = image.convert("RGB")

        width, height = _fit_size(*processed.size)
        thumbnail = processed.resize((width, height), Image.Resampling.LANCZOS)

        buffer = io.BytesIO()
        thumbnail.save(buffer, format="JPEG", quality=JPEG_QUALITY, exif=exif)
        return buffer.getvalue()
