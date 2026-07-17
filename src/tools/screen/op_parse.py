# OmniParser bridge: screenshot -> JSON elements (Junior's "eyes").
# Usage: op-venv/bin/python op_parse.py <screenshot.png> [annotated_out.png]
# Prints ONE line of JSON: {ok, elements:[{i,kind,interactive,content,cx,cy,bbox}], w, h, ms}
# Design: loads models once per PROCESS — callers keep the process alive per task (RAM cap:
# ~2.1GB while alive, 0 when idle) and send one image path per stdin line for follow-up parses.
import sys, os, io, time, json, base64
sys.path.insert(0, '/Users/manvirsingh/Documents/junior/vendor/OmniParser')

import certifi
os.environ.setdefault('SSL_CERT_FILE', certifi.where())
os.environ.setdefault('REQUESTS_CA_BUNDLE', certifi.where())

import torch
from PIL import Image
from util.utils import get_som_labeled_img, get_caption_model_processor, get_yolo_model, check_ocr_box

W = '/Users/manvirsingh/Documents/junior/vendor/OmniParser/weights'
BATCH = int(os.environ.get('OP_BATCH', '16'))
dev = 'mps' if torch.backends.mps.is_available() else 'cpu'

som_model = get_yolo_model(model_path=f'{W}/icon_detect/model.pt')
caption = get_caption_model_processor(model_name='florence2', model_name_or_path=f'{W}/icon_caption_florence', device=dev)

def parse(img_path, out_path=None, crop=None):
    t0 = time.time()
    image = Image.open(img_path).convert('RGB')
    if crop:  # (x, y, w, h) in image pixels — e.g. the browser's web-content area only.
        x, y, w, h = crop
        image = image.crop((max(0, x), max(0, y), min(image.size[0], x + w), min(image.size[1], y + h)))
    Wd, Hd = image.size
    ratio = max(image.size) / 3200
    cfg = {'text_scale': 0.8*ratio, 'text_thickness': max(int(2*ratio),1), 'text_padding': max(int(3*ratio),1), 'thickness': max(int(3*ratio),1)}
    (text, ocr_bbox), _ = check_ocr_box(image, display_img=False, output_bb_format='xyxy', easyocr_args={'text_threshold': 0.8}, use_paddleocr=False)
    annotated_b64, label_coords, els = get_som_labeled_img(
        image, som_model, BOX_TRESHOLD=0.05, output_coord_in_ratio=True, ocr_bbox=ocr_bbox,
        draw_bbox_config=cfg, caption_model_processor=caption, ocr_text=text,
        use_local_semantics=True, iou_threshold=0.7, scale_img=False, batch_size=BATCH)
    if out_path:
        Image.open(io.BytesIO(base64.b64decode(annotated_b64))).save(out_path)
    out = []
    for i, el in enumerate(els):
        x1, y1, x2, y2 = el['bbox']
        out.append({
            'i': i, 'kind': el.get('type','?'), 'interactive': bool(el.get('interactivity')),
            'content': (el.get('content') or '').strip(),
            'cx': int((x1+x2)/2*Wd), 'cy': int((y1+y2)/2*Hd),
            'bbox': [int(x1*Wd), int(y1*Hd), int(x2*Wd), int(y2*Hd)],
        })
    return {'ok': True, 'elements': out, 'w': Wd, 'h': Hd, 'ms': int((time.time()-t0)*1000)}

if __name__ == '__main__':
    img = sys.argv[1] if len(sys.argv) > 1 else None
    ann = sys.argv[2] if len(sys.argv) > 2 else None
    if img:
        print(json.dumps(parse(img, ann)))
        sys.stdout.flush()
    # server mode: one "imgpath[\t]annotatedpath" per stdin line -> one JSON line per parse
    if not img or os.environ.get('OP_SERVE') == '1':
        print(json.dumps({'ok': True, 'ready': True})); sys.stdout.flush()
        for line in sys.stdin:
            line = line.strip()
            if not line: continue
            if line == 'exit': break
            parts = line.split('\t')
            try:
                crop = None
                if len(parts) > 2 and parts[2]:
                    crop = tuple(int(v) for v in parts[2].split(','))
                print(json.dumps(parse(parts[0], parts[1] if len(parts) > 1 else None, crop)))
            except Exception as e:
                print(json.dumps({'ok': False, 'error': str(e)}))
            sys.stdout.flush()
