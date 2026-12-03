"""Local Faster Whisper CLI: UTF-8 JSON stdout; diagnostics on stderr."""
import argparse
import json
import os
from pathlib import Path
import sys
import time


def main():
    parser = argparse.ArgumentParser(description="Transcribe an existing local audio file with Faster Whisper")
    parser.add_argument("audio_path", help="Local audio/video file on the selected Worker")
    parser.add_argument("--model", default="large-v3-turbo")
    parser.add_argument("--language", default=None)
    parser.add_argument("--device", choices=("auto", "cpu", "cuda"), default="auto")
    parser.add_argument("--compute-type", default=None)
    parser.add_argument("--beam-size", type=int, default=5)
    args = parser.parse_args()

    if not Path(args.audio_path).is_file():
        parser.error("Audio file does not exist: " + args.audio_path)

    # NVIDIA pip wheels provide runtime DLLs outside the normal search path.
    dll_dirs = list((Path(sys.prefix) / "Lib/site-packages/nvidia").glob("*/bin"))
    dll_handles = [os.add_dll_directory(str(p)) for p in dll_dirs]
    if dll_dirs:
        os.environ["PATH"] = os.pathsep.join(map(str, dll_dirs)) + os.pathsep + os.environ["PATH"]

    import ctranslate2
    from faster_whisper import WhisperModel
    from faster_whisper.utils import download_model
    from huggingface_hub.errors import LocalEntryNotFoundError

    device = args.device
    if device == "auto":
        device = "cuda" if ctranslate2.get_cuda_device_count() else "cpu"
    compute_type = args.compute_type or ("float16" if device == "cuda" else "int8")
    start = time.monotonic()
    path = Path(args.model)
    if not path.is_dir():
        try:
            path = Path(download_model(args.model, local_files_only=True))
        except LocalEntryNotFoundError:
            print("Downloading model:", args.model, file=sys.stderr, flush=True)
            path = Path(download_model(args.model))

    print("Loading model:", path, device, compute_type, file=sys.stderr, flush=True)
    # Bulk reads avoid slow incremental Windows model reads.
    names = ("model.bin", "config.json", "vocabulary.json", "vocabulary.txt",
             "tokenizer.json", "preprocessor_config.json")
    files = {name: (path / name).read_bytes() for name in names if (path / name).is_file()}
    model = WhisperModel(str(path), device=device, compute_type=compute_type, files=files)
    del files
    print(f"Model ready in {time.monotonic() - start:.2f}s", file=sys.stderr, flush=True)
    segments, info = model.transcribe(args.audio_path, language=args.language, beam_size=args.beam_size)
    output = {
        "language": info.language,
        "language_probability": info.language_probability,
        "duration": info.duration,
        "segments": [{"start": s.start, "end": s.end, "text": s.text} for s in segments],
    }
    json.dump(output, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
