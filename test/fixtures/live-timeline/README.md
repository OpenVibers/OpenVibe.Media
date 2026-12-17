# Synthetic H.264 CMAF fixture

Nine seconds of FFmpeg's generated solid blue image, no audio or external
media. The stream has an IDR at 0, 4, and 8 seconds and complete one-second
CMAF fragments. The test uses these real encoded bytes when the runner has
no FFmpeg/libx264. It still executes every parser, store, HTTP, ACL, clip
worker, and duplicate-derivation assertion.

To regenerate with FFmpeg and libx264:

~~~sh
ffmpeg -nostdin -hide_banner -loglevel error \
  -f lavfi -i color=c=blue:size=96x64:rate=24 -t 9 -an \
  -c:v libx264 -threads:v 1 -preset ultrafast -tune zerolatency \
  -g 96 -keyint_min 96 -sc_threshold 0 /tmp/media-timeline-input.mp4
ffmpeg -nostdin -hide_banner -loglevel error \
  -i /tmp/media-timeline-input.mp4 -map 0:v:0 -c:v copy \
  -movflags +frag_keyframe+empty_moov+default_base_moof+cmaf \
  -frag_duration 1000000 -flush_packets 1 -f mp4 synthetic-cmaf.mp4
~~~
