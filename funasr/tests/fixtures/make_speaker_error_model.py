"""Regenerate tiny speaker test graphs (onnx is needed only to regenerate).

This graph loads as a CAM++ session but rejects 1-second/98-frame input.
It triggers a real Ort::Exception at inference without a model download,
production test hooks, or corrupt files. The output dimension is valid.
"""
from pathlib import Path
from onnx import TensorProto, checker, helper, save

graph = helper.make_graph(
    [helper.make_node("Constant", [], ["embedding"], value=helper.make_tensor(
        "embedding_value", TensorProto.FLOAT, [1, 192], [1.0] * 192,
    ))],
    "speaker_inference_error_fixture",
    [helper.make_tensor_value_info("feature", TensorProto.FLOAT, [1, 999, 80])],
    [helper.make_tensor_value_info("embedding", TensorProto.FLOAT, [1, 192])],
)
model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)], ir_version=8)
checker.check_model(model)
save(model, Path(__file__).with_name("speaker-error.onnx"))

# A valid shape control for always-on CI boundary tests. Real pretrained CAM++
# weights can replace this fixture through FUNASR_MODELS in integration runs.
model.graph.input[0].type.tensor_type.shape.dim[1].ClearField("dim_value")
model.graph.input[0].type.tensor_type.shape.dim[1].dim_param = "frames"
checker.check_model(model)
save(model, Path(__file__).with_name("speaker-valid.onnx"))
