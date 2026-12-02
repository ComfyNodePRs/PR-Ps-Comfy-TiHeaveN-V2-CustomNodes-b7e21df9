"""把 `SaveImageWebsocket` 节点随包提供。

PS 插件靠这个节点把全尺寸图像通过 websocket 取回；ComfyUI 官方只在
`custom_nodes/websocket_image_save.py` 里给了示例，默认并不注册。
这里随包注册一份（若用户已自行安装同名节点则跳过，避免覆盖）。
"""

import time

import comfy.utils
import numpy as np
from PIL import Image


class SaveImageWebsocket:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"images": ("IMAGE",)}}

    RETURN_TYPES = ()
    FUNCTION = "save_images"
    OUTPUT_NODE = True
    CATEGORY = "image"

    def save_images(self, images):
        progress = comfy.utils.ProgressBar(images.shape[0])
        for step, image in enumerate(images):
            array = 255.0 * image.cpu().numpy()
            picture = Image.fromarray(np.clip(array, 0, 255).astype(np.uint8))
            progress.update_absolute(step, images.shape[0], ("PNG", picture, None))
        return {}

    @classmethod
    def IS_CHANGED(cls, images):
        return time.time()
