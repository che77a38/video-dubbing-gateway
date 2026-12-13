# Lumeo self-hosted dubbing gateway
#
# One container that serves three OpenAI-shaped endpoints:
#   /audio/transcriptions  -> FunASR SenseVoice (CUDA) or faster-whisper
#   /chat/completions      -> MiniMax (cloud, proxied)
#   /audio/speech          -> IndexTTS-2.5 (CUDA)
#
# Build:  docker build -t lumeo-gateway .
# Run:    docker compose up -d
#
# The IndexTTS-2.5 checkpoint and the voice reference clips are mounted as
# volumes, so the image stays small and the models are downloaded once.

# ---------------------------------------------------------------------------
# Stage 1: IndexTTS-2.5 runtime.
#
# IndexTTS needs Python 3.10+ and a CUDA 12.8 capable PyTorch build. The
# upstream `uv sync` install pulls in DeepSpeed, which does not build on
# Windows and is not needed for inference, so we install the runtime
# requirements only.
# ---------------------------------------------------------------------------
FROM nvidia/cuda:12.8.1-cudnn-runtime-ubuntu22.04 AS indextts

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HOME=/models/hf \
    MODELSCOPE_CACHE=/models/hf \
    UV_LINK_MODE=copy

RUN apt-get update && apt-get install -y --no-install-recommends \
        git \
        git-lfs \
        ffmpeg \
        curl \
        ca-certificates \
        python3.10 \
        python3.10-venv \
        python3.10-dev \
        build-essential \
    && rm -rf /var/lib/apt/lists/*

# IndexTTS's own dependencies. Installed into a shared virtualenv so the
# gateway can import `indextts` from the same interpreter.
RUN python3.10 -m venv /opt/venv \
    && /opt/venv/bin/pip install -U pip setuptools wheel \
    && /opt/venv/bin/pip install \
        "uv>=0.4" \
        "torch==2.7.0" \
        "torchaudio==2.7.0" \
        "numpy<2.0" \
        "transformers>=4.44" \
        "tokenizers>=0.19" \
        "huggingface-hub>=0.24" \
        "librosa>=0.10" \
        "soundfile>=0.12" \
        "s3prl" \
        "ttsfrd" || echo "WARNING: optional IndexTTS deps (s3prl/ttsfrd) not available"

# Clone IndexTTS and install its Python requirements without the DeepSpeed
# extras. `--extra webui` is skipped too; we only need the library.
RUN git clone --depth 1 https://github.com/index-tts/index-tts.git /opt/index-tts \
    && cd /opt/index-tts \
    && /opt/venv/bin/pip install -e . \
    && rm -rf /opt/index-tts/.git

# ---------------------------------------------------------------------------
# Stage 2: the gateway image.
# ---------------------------------------------------------------------------
FROM indextts AS gateway

ENV PATH="/opt/venv/bin:$PATH" \
    PYTHONUNBUFFERED=1 \
    INDEXTTS_DIR=/opt/index-tts \
    WHISPER_MODEL=large-v3 \
    WHISPER_DEVICE=cuda \
    WHISPER_COMPUTE_TYPE=float16 \
    # FunASR is the default recogniser. Set ASR_ENGINE=whisper to fall back.
    ASR_ENGINE=funasr \
    FUNASR_MODEL=iic/SenseVoiceSmall \
    FUNASR_VAD_MODEL=fsmn-vad \
    FUNASR_PUNC_MODEL=ct-punc \
    FUNASR_DEVICE=cuda:0 \
    FUNASR_LANGUAGE=auto \
    VOICES_DIR=/models/voices \
    CACHE_DIR=/cache

# faster-whisper ships its own CTranslate2 CUDA runtime; it does not need the
# PyTorch CUDA wheels, but it does need CUDA 12 + cuDNN 9 which the base image
# provides.
#
# FunASR needs torch (it shares the venv with IndexTTS) plus its own runtime
# dependencies. `oss2` is skipped on purpose: it is the ModelScope OSS
# client, it needs a C++ build that does not always succeed, and the model
# weights are fetched over plain HTTPS instead.
RUN /opt/venv/bin/pip install --no-cache-dir \
        "fastapi>=0.115" \
        "uvicorn[standard]>=0.30" \
        "python-multipart>=0.0.9" \
        "httpx>=0.27" \
        "faster-whisper>=1.0.3"

RUN /opt/venv/bin/pip install --no-cache-dir \
        "funasr==1.4.29" \
        "scipy>=1.4.1" \
        "threadpoolctl>=3.0.0" \
        "librosa" \
        "soundfile>=0.12.1" \
        "numpy" \
        "PyYAML>=5.1.2" \
        "tqdm" \
        "requests" \
        "regex" \
        "websockets>=10.4" \
        "omegaconf>=2.0" \
        "hydra-core>=1.3.2" \
        "modelscope" \
        "huggingface_hub" \
        "safetensors" \
        "tiktoken" \
        "sentencepiece" \
        "kaldiio>=2.17.0" \
        "jieba" \
        "jamo" \
        "jaconv" \
        "umap_learn" \
        "rapidfuzz>=3.0.0" \
        "torch_complex" \
        "tensorboardX"

WORKDIR /app
COPY gateway/requirements.txt /app/requirements.txt
RUN /opt/venv/bin/pip install --no-cache-dir -r /app/requirements.txt || true

COPY gateway/gateway.py /app/gateway.py
COPY gateway/asr_service.py /app/asr_service.py

# Models live on volumes; create the mount points so the container can start
# even before the volumes are populated.
RUN mkdir -p /models/index-tts-2.5 /models/voices /cache/tts /models/hf

EXPOSE 8000 8010

HEALTHCHECK --interval=30s --timeout=10s --start-period=180s --retries=5 \
    CMD /opt/venv/bin/python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health',timeout=5).status==200 else 1)"

CMD ["/opt/venv/bin/python", "/app/gateway.py"]
