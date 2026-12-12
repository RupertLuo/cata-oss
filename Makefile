.PHONY: setup dev check test build-runtime build-workbench build-frontend funasr-deps funasr-build funasr-models clean

ROOT_DIR := $(CURDIR)
CODEX_DIR := $(ROOT_DIR)/codex
RUNTIME_DIR := $(ROOT_DIR)/runtime
WORKBENCH_DIR := $(ROOT_DIR)/workbench
FUNASR_DIR := $(ROOT_DIR)/funasr

setup:
	@echo "==> Installing desktop workbench dependencies..."
	cd $(WORKBENCH_DIR) && pnpm install --frozen-lockfile

dev:
	@echo "==> Starting Cata Open-Source Desktop (source runtime + plaintext skills)..."
	cd $(WORKBENCH_DIR) && CATALYST_CODEX_DIR=$(RUNTIME_DIR) pnpm --dir apps/desktop run electron:skills

check:
	@echo "==> Checking Rust runtime (catalyst-app-server)..."
	cd $(RUNTIME_DIR) && cargo check -p catalyst-app-server --bin catalyst-app-server
	@echo "==> Checking Rust workbench (catalyst-core-service)..."
	cd $(WORKBENCH_DIR) && cargo check -p catalyst-core-service --bin catalyst-core-service
	@echo "==> Checking Desktop TypeScript..."
	cd $(WORKBENCH_DIR)/apps/desktop && pnpm typecheck

test:
	@echo "==> Testing runtime core crates..."
	cd $(RUNTIME_DIR) && cargo test -p catalyst-credentials -p catalyst-tool-search -p catalyst-private-skills
	@echo "==> Testing workbench local-api..."
	cd $(WORKBENCH_DIR) && cargo test -p catalyst-local-api
	@echo "==> Testing desktop frontend..."
	cd $(WORKBENCH_DIR)/apps/desktop && pnpm test

build-runtime:
	@echo "==> Building release catalyst-app-server..."
	cd $(RUNTIME_DIR) && cargo build --release -p catalyst-app-server --bin catalyst-app-server

build-workbench:
	@echo "==> Building release catalyst-core-service..."
	cd $(WORKBENCH_DIR) && cargo build --release -p catalyst-core-service --bin catalyst-core-service

build-frontend:
	@echo "==> Building desktop frontend production bundle..."
	cd $(WORKBENCH_DIR) && pnpm --filter @catalyst/desktop build

funasr-deps:
	@echo "==> Bootstrapping FunASR C++ dependencies and Sherpa-ONNX Nano SDK (macOS)..."
	cd $(FUNASR_DIR) && ./scripts/bootstrap-deps-macos.sh && ./scripts/bootstrap-sherpa-nano-macos.sh

funasr-build:
	@echo "==> Building FunASR C++ runtime + Nano sidecar (macOS arm64)..."
	cd $(FUNASR_DIR) && cmake --preset macos-release -DFUNASR_BUILD_NANO_SIDECAR=ON && cmake --build --preset macos-release

funasr-models:
	@echo "==> Downloading FunASR Paraformer / VAD / Punc / CAM++ models (macOS)..."
	cd $(FUNASR_DIR) && ./scripts/prepare-models-macos.sh && python3 ./scripts/export-campplus.py

clean:
	rm -rf $(RUNTIME_DIR)/target $(WORKBENCH_DIR)/target $(WORKBENCH_DIR)/apps/desktop/dist $(WORKBENCH_DIR)/apps/desktop/out $(FUNASR_DIR)/out
