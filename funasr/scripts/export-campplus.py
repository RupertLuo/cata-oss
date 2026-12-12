from __future__ import annotations

import argparse
import json
import pathlib
import sys
import wave

import numpy as np
import onnx
import onnxruntime
import torch
from onnxruntime.quantization import QuantType, quantize_dynamic


def normalized(value: np.ndarray) -> np.ndarray:
    value = value.reshape(-1).astype(np.float64)
    norm = np.linalg.norm(value)
    if not np.isfinite(norm) or norm <= np.finfo(np.float64).eps:
        raise RuntimeError("CAM++ produced an invalid embedding")
    return value / norm


def cosine(left: np.ndarray, right: np.ndarray) -> float:
    return float(np.dot(normalized(left), normalized(right)))


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-repo", type=pathlib.Path, required=True)
    parser.add_argument("--speakerlab-repo", type=pathlib.Path, required=True)
    parser.add_argument("--output", type=pathlib.Path, required=True)
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    model_repo = args.model_repo.resolve()
    speakerlab_repo = args.speakerlab_repo.resolve()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    sys.path.insert(0, str(speakerlab_repo))

    from speakerlab.models.campplus.DTDNN import CAMPPlus
    from speakerlab.process.processor import FBank

    model = CAMPPlus(feat_dim=80, embedding_size=192)
    state = torch.load(model_repo / "campplus_cn_common.bin", map_location="cpu")
    model.load_state_dict(state)
    model.eval()

    fp32_path = output / "model.onnx"
    quantized_path = output / "model_quant.onnx"
    dummy_input = torch.randn(1, 345, 80)
    torch.onnx.export(
        model,
        dummy_input,
        fp32_path,
        export_params=True,
        opset_version=11,
        do_constant_folding=True,
        input_names=["feature"],
        output_names=["embedding"],
        dynamic_axes={
            "feature": {0: "batch_size", 1: "frame_num"},
            "embedding": {0: "batch_size"},
        },
        dynamo=False,
    )

    # PyTorch's legacy exporter marks implicit ceil-mode padding as countable,
    # while torch.avg_pool1d excludes that implicit padding. Correct the 3D-Speaker
    # segment-pooling nodes so dynamic frame lengths match PyTorch inference.
    graph = onnx.load(fp32_path)
    corrected_pools = 0
    for node in graph.graph.node:
        if node.op_type != "AveragePool":
            continue
        for attribute in node.attribute:
            if attribute.name == "count_include_pad":
                attribute.i = 0
                corrected_pools += 1
    if corrected_pools == 0:
        raise RuntimeError("CAM++ export contained no segment pooling nodes to validate")
    onnx.checker.check_model(graph)
    onnx.save(graph, fp32_path)

    quantize_dynamic(
        fp32_path,
        quantized_path,
        weight_type=QuantType.QInt8,
        op_types_to_quantize=["MatMul", "Gemm"],
    )

    graph = onnx.load(fp32_path)
    onnx.checker.check_model(graph)
    if [item.name for item in graph.graph.input] != ["feature"]:
        raise RuntimeError("CAM++ ONNX input name is not 'feature'")
    if [item.name for item in graph.graph.output] != ["embedding"]:
        raise RuntimeError("CAM++ ONNX output name is not 'embedding'")

    fp32_session = onnxruntime.InferenceSession(
        str(fp32_path), providers=["CPUExecutionProvider"]
    )
    int8_session = onnxruntime.InferenceSession(
        str(quantized_path), providers=["CPUExecutionProvider"]
    )
    quantized_graph = onnx.load(quantized_path, load_external_data=False)
    quantized_tensor_count = sum(
        initializer.data_type in {onnx.TensorProto.INT8, onnx.TensorProto.UINT8}
        for initializer in quantized_graph.graph.initializer
    )
    feature_extractor = FBank(80, sample_rate=16000, mean_nor=True)
    comparisons: list[dict[str, float | str]] = []
    int8_acceptable = quantized_tensor_count > 0

    for wav_path in sorted((model_repo / "examples").glob("*.wav")):
        with wave.open(str(wav_path), "rb") as wav_file:
            if wav_file.getframerate() != 16000 or wav_file.getsampwidth() != 2:
                raise RuntimeError(f"unexpected public sample format: {wav_path}")
            channels = wav_file.getnchannels()
            samples = np.frombuffer(
                wav_file.readframes(wav_file.getnframes()), dtype="<i2"
            ).reshape(-1, channels)
        waveform = torch.from_numpy(samples[:, 0].copy()).to(torch.float32)
        waveform = (waveform / 32768.0).unsqueeze(0)
        feature = feature_extractor(waveform).unsqueeze(0)
        with torch.no_grad():
            pytorch_embedding = model(feature).detach().cpu().numpy()
        ort_input = feature.cpu().numpy()
        fp32_embedding = fp32_session.run(["embedding"], {"feature": ort_input})[0]
        int8_embedding = int8_session.run(["embedding"], {"feature": ort_input})[0]
        pytorch_fp32 = cosine(pytorch_embedding, fp32_embedding)
        fp32_int8 = cosine(fp32_embedding, int8_embedding)
        if pytorch_fp32 < 0.9999:
            raise RuntimeError(
                f"PyTorch/FP32 cosine below 0.9999 for {wav_path.name}: {pytorch_fp32}"
            )
        if fp32_int8 < 0.995:
            int8_acceptable = False
        comparisons.append(
            {
                "sample": wav_path.name,
                "pytorch_fp32_cosine": pytorch_fp32,
                "fp32_int8_cosine": fp32_int8,
            }
        )

    if len(comparisons) != 3:
        raise RuntimeError("expected three pinned CAM++ public samples")

    metadata = {
        "precision": "int8" if int8_acceptable else "fp32",
        "selected_file": "model_quant.onnx" if int8_acceptable else "model.onnx",
        "quantized_tensor_count": quantized_tensor_count,
        "comparisons": comparisons,
    }
    (output / "export.json").write_text(
        json.dumps(metadata, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(json.dumps(metadata, ensure_ascii=True))


if __name__ == "__main__":
    main()
