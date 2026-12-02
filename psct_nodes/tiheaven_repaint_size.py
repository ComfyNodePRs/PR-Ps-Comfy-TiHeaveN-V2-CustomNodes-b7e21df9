class TiHeaveNRepaintSize:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE",),
                "min_long_side": ("INT", {"default": 768, "min": 1, "max": 16384, "step": 1}),
                "max_long_side": ("INT", {"default": 2560, "min": 1, "max": 16384, "step": 1}),
            },
        }

    RETURN_TYPES = ("INT",)
    RETURN_NAMES = ("long_side",)
    FUNCTION = "calculate"
    CATEGORY = "image/size"

    def calculate(self, image, min_long_side, max_long_side):
        shape = tuple(image.shape)
        if len(shape) == 4:
            rows, columns = int(shape[1]), int(shape[2])
        elif len(shape) == 3:
            rows, columns = int(shape[0]), int(shape[1])
        else:
            raise ValueError("image must be a 3D or 4D tensor")

        lower = min(int(min_long_side), int(max_long_side))
        upper = max(int(min_long_side), int(max_long_side))
        source_long_side = max(rows, columns)
        return (max(lower, min(source_long_side, upper)),)


NODE_CLASS_MAPPINGS = {"TiHeaveNRepaintSize": TiHeaveNRepaintSize}
NODE_DISPLAY_NAME_MAPPINGS = {"TiHeaveNRepaintSize": "TiHeaveN重绘尺寸"}
