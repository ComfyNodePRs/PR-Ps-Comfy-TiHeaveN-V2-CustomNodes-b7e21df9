import cv2
import numpy as np
import torch


class TiHeaveNColorRepair:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE",),
                "reference": ("IMAGE",),
                "strength": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.05}),
                # 保留 COMBO 列表结构，后续新增模式直接往列表里加
                "mode": (["孤海模式"], {"default": "孤海模式"}),
            },
            "optional": {
                "mask": ("MASK",),
            },
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("image",)
    FUNCTION = "repair"
    CATEGORY = "image/color"

    @staticmethod
    def _to_batch(image):
        batch = image.detach().cpu().numpy()
        if batch.ndim == 3:
            batch = batch[None]
        return batch.astype(np.float32, copy=False)

    @staticmethod
    def _resize_reference(reference, width, rows):
        if reference.shape[:2] == (rows, width):
            return reference
        return cv2.resize(reference, (width, rows), interpolation=cv2.INTER_AREA)

    @staticmethod
    def _resize_mask(mask, width, rows):
        if mask.shape == (rows, width):
            return mask
        return cv2.resize(mask, (width, rows), interpolation=cv2.INTER_LINEAR)

    @staticmethod
    def _match_global_color(target, reference, strength):
        if strength <= 0:
            return target

        rows, width = target.shape[:2]
        scale = min(1.0, 256.0 / float(max(rows, width)))
        sample_width = max(1, int(round(width * scale)))
        sample_rows = max(1, int(round(rows * scale)))
        source = cv2.resize(target, (sample_width, sample_rows), interpolation=cv2.INTER_AREA)
        destination = cv2.resize(reference, (sample_width, sample_rows), interpolation=cv2.INTER_AREA)

        source_gray = cv2.cvtColor(source, cv2.COLOR_RGB2GRAY)
        destination_gray = cv2.cvtColor(destination, cv2.COLOR_RGB2GRAY)
        source_detail = source_gray - cv2.GaussianBlur(source_gray, (0, 0), 1.5)
        destination_detail = destination_gray - cv2.GaussianBlur(destination_gray, (0, 0), 1.5)
        structure_weight = 1.0 / (1.0 + ((source_detail - destination_detail) / 0.02) ** 2)

        candidates = np.max(np.abs(destination - source), axis=2) <= 24.0 / 255.0
        candidates &= np.abs(destination_gray - source_gray) <= 18.0 / 255.0
        candidates &= structure_weight > 0.8
        candidates = cv2.erode(candidates.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
        minimum_samples = max(16, candidates.size * 0.05)
        if np.count_nonzero(candidates) < minimum_samples:
            return target

        source_samples = source[candidates].astype(np.float64)
        destination_samples = destination[candidates].astype(np.float64)
        weights = structure_weight[candidates]
        gain = np.ones(3, dtype=np.float64)
        offset = np.median(destination_samples - source_samples, axis=0)

        for _ in range(6):
            residual = destination_samples - (source_samples * gain + offset)
            center = np.median(residual, axis=0)
            scale_value = np.maximum(
                np.median(np.abs(residual - center), axis=0) * 1.4826, 0.004
            )
            deviation = np.max(np.abs(residual - center) / (4.685 * scale_value), axis=1)
            robust_weight = np.maximum(1.0 - deviation**2, 0.0) ** 2 * weights
            weight_sum = robust_weight.sum()
            if weight_sum < max(16, len(source_samples) * 0.1):
                return target
            normalized = robust_weight[:, None] / weight_sum
            source_mean = (source_samples * normalized).sum(axis=0)
            destination_mean = (destination_samples * normalized).sum(axis=0)
            variance = ((source_samples - source_mean) ** 2 * normalized).sum(axis=0)
            covariance = (
                (source_samples - source_mean)
                * (destination_samples - destination_mean)
                * normalized
            ).sum(axis=0)
            gain = np.clip((covariance + 1e-4) / (variance + 1e-4), 0.9, 1.1)
            offset = np.clip(
                destination_mean - source_mean * gain, -24.0 / 255.0, 24.0 / 255.0
            )

        stable = (
            np.max(np.abs(destination_samples - (source_samples * gain + offset)), axis=1)
            < 0.035
        ) & (weights > 0.5)
        if np.count_nonzero(stable) < max(minimum_samples, len(source_samples) * 0.6):
            return target

        blend = min(float(strength), 1.0)
        gain = (1.0 + (gain - 1.0) * blend).astype(np.float32)
        offset = (offset * blend).astype(np.float32)
        return np.clip(target * gain + offset, 0.0, 1.0)

    @staticmethod
    def _harmonize_global(target, reference, strength, mask):
        reference = TiHeaveNColorRepair._resize_reference(reference, target.shape[1], target.shape[0])
        corrected = TiHeaveNColorRepair._match_global_color(target, reference, strength)
        if mask is None:
            return corrected
        mask = TiHeaveNColorRepair._resize_mask(
            np.clip(mask.astype(np.float32, copy=False), 0.0, 1.0),
            target.shape[1],
            target.shape[0],
        )
        soft_mask = cv2.GaussianBlur(mask, (0, 0), 4.0)[..., None]
        return corrected * soft_mask + target * (1.0 - soft_mask)

    def repair(self, image, reference, strength, mask=None, mode="孤海模式"):
        targets = self._to_batch(image)
        references = self._to_batch(reference)
        masks = None
        if mask is not None:
            masks = mask.detach().cpu().numpy().astype(np.float32, copy=False)
            if masks.ndim == 2:
                masks = masks[None]

        outputs = targets.copy()
        for index in range(targets.shape[0]):
            target = targets[index]
            reference_frame = references[index] if index < references.shape[0] else references[0]
            frame_mask = None
            if masks is not None:
                frame_mask = masks[index] if index < masks.shape[0] else masks[0]
                frame_mask = np.clip(frame_mask, 0.0, 1.0)

            alpha = target[..., 3:4] if target.shape[2] == 4 else None
            # 当前仅保留孤海模式；参数 mode 留在签名和 COMBO 列表中，方便以后扩展
            repaired = self._harmonize_global(
                target[..., :3], reference_frame[..., :3], strength, frame_mask
            )
            if alpha is not None:
                repaired = np.concatenate([repaired, alpha], axis=2)
            outputs[index] = repaired

        result = torch.from_numpy(outputs.astype(np.float32, copy=False))
        return (result.to(device=image.device, dtype=image.dtype),)


NODE_CLASS_MAPPINGS = {"TiHeaveNColorRepair": TiHeaveNColorRepair}
NODE_DISPLAY_NAME_MAPPINGS = {"TiHeaveNColorRepair": "TiHeaveN颜色修复"}
