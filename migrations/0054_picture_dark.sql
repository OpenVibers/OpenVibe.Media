-- phase: expand
-- Whether a VOD's or clip's video is black all the way (server/thumbnails/thumbnail-service.js generatePicture): the
-- picture job found its frame nearly black, searched the whole length for a brighter one and found none (12-24: clip
-- 604's card was pure black while 1.8 s of its middle showed the scene). The lists read it as picture_dark, so a card
-- can say so instead of showing a black box. false: a picture was judged and is not black. Rows made before this, and
-- pictures taken at a recording's live edge, are not judged (NULL).
ALTER TABLE vods ADD COLUMN IF NOT EXISTS picture_dark boolean;
ALTER TABLE clips ADD COLUMN IF NOT EXISTS picture_dark boolean;
