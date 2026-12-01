"""One anonymous, sequential YoutubeDL instance per process and outbound proxy."""
import contextlib
import hashlib
import io
import json
import os
import re
import resource
import shutil
import sys

# Import only the distribution shipped by the image. A custom executable can use the CLI.
ZIP_SHA256 = "1fa6733c37ea6fb51c99ad8fe785e7b7e5f3246c9b980230329d4fb72ed8d4d6"
MAX_RESULT = 4 * 1024 * 1024


def main():
    binary = shutil.which(sys.argv[1])
    if not binary:
        return 78
    binary = os.path.abspath(binary)
    with open(binary, "rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != ZIP_SHA256:
            return 78
    sys.path[:0] = [binary, os.path.join(os.path.dirname(__file__), "python-deps")]
    import yt_dlp
    from yt_dlp.globals import plugin_dirs
    from yt_dlp.utils import DownloadError

    options = yt_dlp.parse_options(sys.argv[2:])
    plugin_dirs.value = options.options.plugin_dirs
    # Capture the CLI's --print projection, including its handling of missing fields.
    wire = sys.stdout
    result = io.StringIO()
    with contextlib.redirect_stdout(result), yt_dlp.YoutubeDL(options.ydl_opts) as downloader:
        if "Requests" not in downloader._request_director.handlers:
            return 78
        print("READY", file=wire, flush=True)
        for line in sys.stdin.buffer:
            video_id = line.rstrip(b"\n")
            if not re.fullmatch(rb"[A-Za-z0-9_-]{11}", video_id):
                return 1
            downloader.cookiejar.clear()
            try:
                downloader._download_retcode = 0
                status = downloader.download(["https://www.youtube.com/watch?v=" + video_id.decode("ascii")])
                value = result.getvalue().strip()
                if status or not value or len(value.encode("utf-8")) > MAX_RESULT:
                    message = '"error":"invalid extractor output"'
                else:
                    message = '"result":' + value
            except DownloadError as error:
                # Sent only through the private pipe for the same classifier used by the CLI.
                message = '"error":' + json.dumps(str(error)[-16384:])
            peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            peak_kib = peak / 1024 if sys.platform == "darwin" else peak
            retire = peak_kib >= 192 * 1024
            wire.write('{"retire":' + ('true' if retire else 'false') + ',' + message + '}\n')
            wire.flush()
            result.seek(0)
            result.truncate()
            value = message = None
            if retire:
                break
    return 0


if __name__ == "__main__":
    sys.exit(main())
