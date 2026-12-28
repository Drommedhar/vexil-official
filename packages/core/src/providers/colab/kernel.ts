import type { ColabModel } from './models.js';
import type { ChatTurn } from '../toolChatAdapter.js';

export const RESULT_PREFIX = 'VEXIL_COLAB_RESULT=';

// Colab keeps the Python kernel across exec calls. Only retain one model between turns.
const GPU = `
import gc, json, torch

def _vexil_gpu():
    if not torch.cuda.is_available():
        raise RuntimeError("No CUDA GPU in this Colab session. Start a GPU runtime and reconnect.")
    gc.collect()
    torch.cuda.empty_cache()
    free, total = torch.cuda.mem_get_info(0)
    cached = globals().get("_vexil_model")
    if cached is not None:
        free += cached.get_memory_footprint()
    return dict(name=torch.cuda.get_device_name(0), gib=min(free, total) / 2**30)
`;

const METADATA = `
def _vexil_inspect(repo):
    from huggingface_hub import model_info
    from transformers import AutoConfig, AutoTokenizer
    info = model_info(repo, token=False)
    if info.gated or info.private or info.pipeline_tag not in (None, "text-generation"):
        raise ValueError("Choose a public, ungated text-generation model.")
    if not info.safetensors or not info.safetensors.total:
        raise ValueError("Cannot estimate this model. Choose a full Transformers safetensors checkpoint.")
    options = dict(revision=info.sha, token=False, trust_remote_code=False)
    config = AutoConfig.from_pretrained(repo, **options)
    if getattr(config, "quantization_config", None) or getattr(config, "is_encoder_decoder", False):
        raise ValueError("Choose an unquantized decoder-only model for FP16 inference.")
    if not any(a.endswith("ForCausalLM") for a in config.architectures or []):
        raise ValueError("Expected a Transformers causal language model.")
    tokenizer = AutoTokenizer.from_pretrained(repo, **options)
    if not tokenizer.chat_template:
        raise ValueError("This tokenizer has no chat template. Choose an instruct or chat variant.")
    heads = config.num_attention_heads
    return dict(gpu=_vexil_gpu(), revision=info.sha, parameters=info.safetensors.total,
                layers=config.num_hidden_layers, kvHeads=getattr(config, "num_key_value_heads", None) or heads,
                headDim=getattr(config, "head_dim", None) or config.hidden_size // heads,
                context=config.max_position_embeddings, nativeTools=config.model_type in ("qwen3", "qwen2"))
`;

const INFERENCE = `
def _vexil_generate(request):
    global _vexil_model, _vexil_tokenizer, _vexil_id
    from transformers import AutoModelForCausalLM, AutoTokenizer
    model_id = request["model"]
    key = (model_id, request.get("revision"))
    if globals().get("_vexil_id") != key:
        _vexil_id = _vexil_model = _vexil_tokenizer = None
        if _vexil_gpu()["gib"] < request["minGiB"]:
            raise RuntimeError("Insufficient free GPU memory. Reconnect and choose a smaller Colab model.")
        options = dict(revision=key[1], token=False, trust_remote_code=False)
        _vexil_tokenizer = AutoTokenizer.from_pretrained(model_id, **options)
        _vexil_model = AutoModelForCausalLM.from_pretrained(
            model_id, device_map={"": 0}, torch_dtype=torch.float16, use_safetensors=True, **options
        ).eval()
        _vexil_id = key

    prompt = _vexil_tokenizer.apply_chat_template(
        request["messages"], tools=request.get("tools"), tokenize=False,
        add_generation_prompt=True, enable_thinking=False
    )
    inputs = _vexil_tokenizer(prompt, return_tensors="pt", add_special_tokens=False).to("cuda:0")
    length = inputs.input_ids.shape[1]
    limit = request["context"] - 2048
    if length > limit:
        raise ValueError(f"Colab prompt has {length} tokens. Shorten the chat or attachments to fit {limit} tokens.")
    with torch.inference_mode():
        output = _vexil_model.generate(
            **inputs, max_new_tokens=2048, do_sample=True, temperature=0.7, top_p=0.8, top_k=20
        )
    return _vexil_tokenizer.decode(output[0, length:], skip_special_tokens=True)
`;

function script(body: string, expression: string): string {
  return `${GPU}${body}
try:
    print("${RESULT_PREFIX}" + json.dumps({"result": ${expression}}))
except Exception as error:
    print("${RESULT_PREFIX}" + json.dumps({"error": str(error)[:600]}))
`;
}

export const PROBE_GPU = script('', '_vexil_gpu()');

function dataExpression(data: unknown): string {
  const payload = Buffer.from(JSON.stringify(data)).toString('base64');
  return `json.loads(base64.b64decode("${payload}"))`;
}

export function inspectionScript(id: string): string {
  return script(`import base64\n${METADATA}`, `_vexil_inspect(${dataExpression(id)})`);
}

function portablePrompt({ messages, tools }: ChatTurn) {
  const instructions = tools ? [
    'To use a tool reply only with <tool_call>{"name":"tool_name","arguments":{}}</tool_call>.',
    'For a final answer reply in plain text.',
    JSON.stringify(tools),
  ] : [];
  const transcript = messages.map(message =>
    `${message.role}: ${message.tool_calls ? JSON.stringify(message.tool_calls) : message.content}`);
  return [{ role: 'user', content: [...instructions, ...transcript].join('\n\n') }];
}

export function generationScript(turn: ChatTurn, profile: ColabModel): string {
  const { model, messages, tools } = turn;
  // Template tools expect objects, while the OpenAI transport stores serialized arguments.
  const history = messages.map(message => ({
    ...message,
    tool_calls: message.tool_calls?.map(call => ({
      ...call,
      function: { ...call.function, arguments: JSON.parse(call.function.arguments) },
    })),
  }));
  const data = dataExpression({
    model, minGiB: profile.minGiB, revision: profile.revision, context: profile.context,
    messages: profile.nativeTools ? history : portablePrompt(turn),
    tools: profile.nativeTools ? tools : undefined,
  });
  return script(`import base64\n${INFERENCE}`, `_vexil_generate(${data})`);
}
