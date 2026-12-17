-- Synthetic schema and data for a disposable PostgreSQL cluster only.
CREATE SCHEMA ov_live;
CREATE TABLE ov_live.streams (id bigint, channel_id bigint, user_id bigint, managed_stream_id bigint,
    started_at text, ended_at text, is_live bigint, end_reason text, protocol text);
CREATE TABLE ov_live.stream_history (id bigint, stream_id bigint, kind text, vod_id bigint, at_sec double precision, end_sec double precision);
CREATE SCHEMA ov_media;
CREATE TABLE ov_media.vods (id bigint, app_id text, stream_id bigint, is_recording bigint, clips_only bigint, visibility text, duration_seconds bigint);
CREATE TABLE ov_media.media_recording_parts (vod_id bigint);
CREATE TABLE ov_media.media_broadcast_parts (legacy_vod_id bigint);
CREATE TABLE ov_media.media_broadcast_live_aliases (live_stream_id bigint);
INSERT INTO ov_live.streams VALUES
  (1,30,88,99,'2026-12-16 22:00:00','2026-12-16 22:04:00',0,'heartbeat_lost','webrtc'),
  (2,30,88,99,'2026-12-16 22:05:00','2026-12-16 22:06:00',0,'streamer','rtmp'),
  (3,30,88,99,'2026-12-16 22:07:00','2026-12-16 22:08:00',0,'ingest_ended','untrusted raw method'),
  (4,30,88,99,'2026-12-16 22:09:00','2026-12-16 22:10:00',0,NULL,'rtmp'),
  (5,30,88,99,'2026-12-16 22:11:00','2026-12-16 22:12:00',0,NULL,'rtmp'),
  (6,30,88,99,'2026-12-16T22:13:00.100Z','2026-12-16T22:14:00.100Z',0,NULL,'rtmp'),
  (7,31,88,99,'2026-11-16 22:00:00','2026-11-16 22:04:00',0,NULL,'webrtc'),
  (8,32,88,99,'2026-11-17T16:00:00.000Z','2026-11-17 16:01:00',0,NULL,'webrtc'),
  (9,33,88,99,'2026-12-17T16:00:00.001Z','2026-12-17 16:01:00',0,NULL,'webrtc'),
  (10,34,88,99,'2026-12-17T15:59:00.001Z','2026-12-17 15:59:59',0,NULL,'webrtc');
INSERT INTO ov_live.stream_history VALUES
  (1,1,'part',101,0,55), (2,1,'part',102,60,119), (3,1,'part',103,120,239),
  (4,2,'part',104,0,59), (5,3,'part',105,0,59), (6,4,'part',106,0,59),
  (7,5,'part',107,0,NULL), (8,6,'part',108,0,59), (9,1,'shape',NULL,10,NULL),
  (10,8,'part',109,0,30), (11,10,'part',110,0,10.5), (12,10,'part',111,11.75,20.2);
INSERT INTO ov_media.vods VALUES
  (101,'live',1,0,0,'public',55), (102,'live',1,0,0,'public',59), (103,'live',1,0,0,'public',119),
  (104,'live',2,0,0,'public',59), (105,'live',3,0,0,'public',59), (106,'live',4,0,0,'public',59),
  (107,'live',5,0,0,'public',59), (108,'live',6,0,0,'public',59), (121,'other',1,0,0,'public',100),
  (109,'live',8,0,0,'public',30), (110,'live',10,0,0,'public',10), (111,'live',10,0,0,'public',9);
INSERT INTO ov_media.media_recording_parts VALUES (108);

