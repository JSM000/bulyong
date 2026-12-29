"use strict";

const $ = id => document.getElementById(id);
const fields = {id:"물품고유번호", rfid:"RFID 관리번호", g2b:"G2B목록번호",
  name:"G2B물품분류명", spec:"G2B목록명", location:"설치장소", price:"취득금액"};
const storageKey = "inventory-label-roster-v1";
const unsavedKey = "inventory-label-unsaved-v1";
const rosterSheet = "불용처리 대상";
const lensKey = "inventory-label-lens-v1";
const appVersion = document.currentScript?.src.match(/v=(\d+)/)?.[1] || "";
const defaultSource = "data/catalog.xlsx";  // Replace this file to update the built-in catalog.
const rows = new Map();
let catalog, busy = false, workerPromise, photoUrl;
let cameraStream, openingCamera = false, capturing = false, cameraRequest = 0;
// JSON turns the Date cells read with cellDates into ISO strings; revive them so exports keep real dates.
const storedDate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function restoreRecord(record) {
  if (Array.isArray(record.cells)) {
    record.cells = record.cells.map(cell => typeof cell === "string" && storedDate.test(cell) ? new Date(cell) : cell);
  }
  return record;
}
let rosterMissing = true;  // Nothing stored here: a first visit, or the browser data was cleared.
let unsaved = 0;           // Changes that are in no file yet.
try {
  const stored = localStorage.getItem(storageKey);
  rosterMissing = stored === null;
  for (const record of JSON.parse(stored || "[]")) rows.set(record.key, restoreRecord(record));
  unsaved = Number(localStorage.getItem(unsavedKey) ?? rows.size) || 0;
} catch { /* Browsers can disable local storage. */ }

function normalize(value) {
  return String(value ?? "").normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g,"");
}

function status(id, message, tone = "") {
  $(id).textContent = message;
  $(id).className = "status " + tone;
}

function setBusy(value) {
  busy = value;
  $("source").disabled = value;
  $("photos").disabled = value || !catalog;
  $("query").disabled = value || !catalog;
  $("lookup").querySelector("button").disabled = value || !catalog;
  updateCameraControls();
  updateAdjustControls();
}

function updateCameraControls() {
  $("camera-open").disabled = busy || !catalog || openingCamera || Boolean(cameraStream);
  $("camera-file").disabled = busy || !catalog || openingCamera || Boolean(cameraStream);
  $("camera-lens").hidden = lens.list.length < 2;
  $("camera-lens").disabled = busy || capturing || openingCamera || !cameraStream;
  $("camera-shot").disabled = busy || capturing || !cameraStream || !$("camera-video").videoWidth;
  updateCaptureActions();
}

// One thing at a time: the start buttons give way to the open camera or photo.
function updateCaptureActions() {
  $("capture-actions").hidden = !$("camera-panel").hidden || !$("adjust-panel").hidden;
}

// Android names its lenses "camera 0, facing back", "camera 2, facing back", … The lowest number is the main one.
// Asked only for a rear camera, Chrome may pick the ultra-wide, which is blurry up close.
const lens = {list:[],note:""};
const lensNumber = device => Number(device.label.match(/^camera2? (\d+), facing back$/i)?.[1] ?? NaN);

async function listLenses() {
  const devices = await navigator.mediaDevices.enumerateDevices?.().catch(() => []) || [];
  lens.list = devices.filter(device => device.kind === "videoinput" && /back|rear|후면/i.test(device.label))
    .sort((a,b) => (lensNumber(a) || 0) - (lensNumber(b) || 0));
}

function preferredLens() {
  let saved = null;
  try {
    saved = localStorage.getItem(lensKey);
  } catch { /* The main lens is used instead. */ }
  return lens.list.find(device => device.label === saved) || lens.list.find(device => !Number.isNaN(lensNumber(device)));
}

// "wanted" is a lens the user chose; otherwise the remembered or main one is opened.
async function openRearStream(wanted = null) {
  const open = source => navigator.mediaDevices.getUserMedia({audio:false,video:{...source,width:{ideal:2400},height:{ideal:1600}}});
  const anyRear = {facingMode:{ideal:"environment"}};
  lens.note = "";
  // A phone needs a moment to release one lens before it opens another.
  const openLens = async device => {
    for (const delay of [0,300,900]) {
      if (delay) await wait(delay);
      try {
        return await open({deviceId:{exact:device.deviceId}});
      } catch (error) {
        lens.note = device.label + " 열기 실패 (" + error.name + ")";
      }
    }
    return null;
  };
  // Lens names are hidden until the camera has been allowed once.
  await listLenses();
  const known = wanted || preferredLens();
  if (known) return await openLens(known) || open(anyRear);
  const stream = await open(anyRear);
  await listLenses();
  const main = preferredLens();
  if (!main || main.label === stream.getVideoTracks()[0].label) return stream;
  stream.getTracks().forEach(track => track.stop());
  return await openLens(main) || open(anyRear);
}

function switchLens() {
  if (busy || capturing || !cameraStream || lens.list.length < 2) return;
  const current = lens.list.findIndex(device => device.label === cameraStream.getVideoTracks()[0].label);
  const next = lens.list[(current + 1) % lens.list.length];
  closeCamera();
  openCamera(next);
}

async function openCamera(wanted = null) {
  if (busy || !catalog || cameraStream || openingCamera) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    $("camera-file").click();
    return;
  }
  closeAdjust();
  const request = ++cameraRequest;
  openingCamera = true;
  $("camera-panel").hidden = false;
  updateCameraControls();
  status("photo-status","카메라를 여는 중…");
  try {
    const stream = await openRearStream(wanted);
    if (request !== cameraRequest) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    cameraStream = stream;
    $("camera-video").srcObject = stream;
    await $("camera-video").play();
    tuneCamera(stream.getVideoTracks()[0]);
    if (request !== cameraRequest) return;
    if (wanted && stream.getVideoTracks()[0].label === wanted.label) {
      try {
        localStorage.setItem(lensKey,wanted.label);
      } catch { /* The choice lasts until the page is closed. */ }
    }
    status("photo-status",wanted && lens.note ? "이 렌즈는 열 수 없습니다." : "");
  } catch {
    if (request !== cameraRequest) return;
    closeCamera();
    status("photo-status","카메라를 열 수 없습니다. 기본 카메라나 갤러리를 이용하세요.","error");
  } finally {
    if (request === cameraRequest) {
      openingCamera = false;
      updateCameraControls();
    }
  }
}

function closeCamera() {
  ++cameraRequest;
  cameraStream?.getTracks().forEach(track => track.stop());
  cameraStream = null;
  openingCamera = false;
  $("camera-video").srcObject = null;
  $("camera-panel").hidden = true;
  updateCameraControls();
}

const wait = ms => new Promise(resolve => setTimeout(resolve,ms));

// Zoom stays at 1x: browsers zoom digitally, which enlarges the photo but halves its real detail.
async function tuneCamera(track) {
  try {
    let abilities = {};
    // Chrome on Android reports these only a moment after the camera starts.
    for (let i = 0; i < 6 && track.readyState === "live"; i++) {
      abilities = track.getCapabilities?.() || {};
      if (abilities.focusMode) break;
      await wait(250);
    }
    if (abilities.focusMode?.includes("continuous")) await track.applyConstraints({advanced:[{focusMode:"continuous"}]});
  } catch { /* The camera still works without these. */ }
}

// Shown under "자세히": which lens the browser picked and whether it can focus.
function describeCamera(track) {
  const {zoom,focusMode} = track.getSettings?.() || {};
  return [track.label,focusMode && "초점 " + focusMode,zoom && "확대 " + zoom,
    lens.list.length && "렌즈 목록: " + lens.list.map(device => device.label).join(" / "),lens.note,"앱 v" + appVersion].filter(Boolean).join(" · ");
}

// A still photo is sharper than a video frame, but not every browser can take one, and some never answer.
let stillAvailable = true;
async function takeStill(track, aspect) {
  if (!stillAvailable || typeof ImageCapture === "undefined") return null;
  const within = (promise, ms) => Promise.race([promise,wait(ms).then(() => { throw new Error("시간 초과"); })]);
  let image;
  try {
    const capture = new ImageCapture(track);
    const settings = {};
    try {
      const {imageWidth,imageHeight} = await within(capture.getPhotoCapabilities(),1000);
      const fit = (range, size) => Math.min(range.max,Math.max(range.min,size));
      if (imageWidth?.max && imageHeight?.max) {
        const landscape = imageWidth.max >= imageHeight.max;
        settings.imageWidth = fit(imageWidth,landscape ? 4000 : 3000);
        settings.imageHeight = fit(imageHeight,landscape ? 3000 : 4000);
      }
    } catch { /* Use the browser's default size. */ }
    image = await createImageBitmap(await within(capture.takePhoto(settings),4000));
    // Turned differently from the preview: the guide could not be placed on it.
    if ((image.width > image.height) !== (aspect > 1)) return null;
    // The preview is the middle of the photo, cut to the video's shape.
    const width = Math.min(image.width,image.height * aspect), height = width / aspect;
    const scale = Math.min(1,4000 / Math.max(width,height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    canvas.getContext("2d").drawImage(image,(image.width - width) / 2,(image.height - height) / 2,width,height,0,0,canvas.width,canvas.height);
    return canvas;
  } catch {
    stillAvailable = false;  // Do not make every later shot wait for the same failure.
    return null;
  } finally {
    image?.close?.();
  }
}

function cropCameraGuide(frame, videoBox, guideBox) {
  const scale = Math.max(videoBox.width / frame.width,videoBox.height / frame.height);
  if (!scale) return null;
  // object-fit: cover fills the video element and hides the overflow evenly on both sides.
  const imageLeft = videoBox.left + (videoBox.width - frame.width * scale) / 2;
  const imageTop = videoBox.top + (videoBox.height - frame.height * scale) / 2;
  const left = Math.max(0,Math.floor((guideBox.left - imageLeft) / scale));
  const top = Math.max(0,Math.floor((guideBox.top - imageTop) / scale));
  const right = Math.min(frame.width,Math.ceil((guideBox.right - imageLeft) / scale));
  const bottom = Math.min(frame.height,Math.ceil((guideBox.bottom - imageTop) / scale));
  if (right <= left || bottom <= top) return null;
  const crop = document.createElement("canvas");
  crop.width = right - left;
  crop.height = bottom - top;
  crop.getContext("2d").drawImage(frame,left,top,crop.width,crop.height,0,0,crop.width,crop.height);
  return crop;
}

async function captureLabel() {
  const video = $("camera-video");
  if (busy || capturing || !cameraStream || !video.videoWidth) return;
  capturing = true;
  updateCameraControls();
  const track = cameraStream.getVideoTracks()[0];
  try {
    status("photo-status","촬영 중… 휴대폰을 움직이지 마세요.");
    const frame = document.createElement("canvas");
    frame.width = video.videoWidth;
    frame.height = video.videoHeight;
    frame.getContext("2d").drawImage(video,0,0);
    const still = await takeStill(track,frame.width / frame.height);
    if (!cameraStream) {
      status("photo-status","촬영을 취소했습니다.");
      return;
    }
    const canvas = still || frame;
    const videoBox = video.getBoundingClientRect(), guideBox = $("camera-guide").getBoundingClientRect();
    // A still may be framed slightly differently from the preview, so leave a margin around the guide.
    const margin = still ? guideBox.width * 0.06 : 0;
    const guide = cropCameraGuide(canvas,videoBox,{left:Math.max(videoBox.left,guideBox.left - margin),right:Math.min(videoBox.right,guideBox.right + margin),
      top:Math.max(videoBox.top,guideBox.top - margin),bottom:Math.min(videoBox.bottom,guideBox.bottom + margin)});
    // Scan only what was on screen, so a label hidden outside the preview is never added.
    const visible = cropCameraGuide(canvas,videoBox,videoBox) || canvas;
    const photo = await new Promise(resolve => visible.toBlob(resolve,"image/jpeg",0.92));
    if (!photo) throw new Error("촬영 실패");
    await scan([new File([photo],"라벨 " + new Date().toLocaleTimeString("ko-KR"),{type:"image/jpeg"})],guide,
      [(still ? "고화질 사진 " : "영상 화면 ") + canvas.width + "×" + canvas.height,describeCamera(track)].filter(Boolean).join(" · "));
  } catch {
    status("photo-status","사진을 저장하지 못했습니다. 다시 촬영하세요.","error");
  } finally {
    capturing = false;
    updateCameraControls();
    // Some phones stop the preview after a still photo.
    if (cameraStream && track.readyState === "ended") {
      closeCamera();
      openCamera();
    }
  }
}

// Gallery photos: the user drags and zooms each photo under the same guide the camera uses.
const adjust = {queue:[], total:0, image:null, request:0, x:0, y:0, scale:1, min:1, max:1, turn:0,
  pointers:new Map(), frame:0};

function updateAdjustControls() {
  for (const id of ["adjust-scan","adjust-rotate","adjust-skip"]) $(id).disabled = busy || !adjust.image;
  updateCaptureActions();
}

function canvasPoint(event) {
  const box = $("adjust-canvas").getBoundingClientRect();
  return {x:event.clientX - box.left, y:event.clientY - box.top};
}

function adjustExtent() {
  const {width,height} = adjust.image;
  return adjust.turn % 2 ? {width:height,height:width} : {width,height};
}

function fitAdjust() {
  const box = $("adjust-canvas").getBoundingClientRect();
  const {width,height} = adjustExtent();
  const fit = Math.min(box.width / width,box.height / height);
  adjust.scale = fit;
  adjust.min = fit * 0.5;
  adjust.max = Math.max(fit * 12,3);
  adjust.x = box.width / 2;
  adjust.y = box.height / 2;
}

function clampAdjust() {
  // Keep the stage center over the photo so it can never be dragged out of sight.
  const box = $("adjust-canvas").getBoundingClientRect();
  const {width,height} = adjustExtent();
  const halfWidth = width * adjust.scale / 2, halfHeight = height * adjust.scale / 2;
  adjust.x = Math.min(box.width / 2 + halfWidth,Math.max(box.width / 2 - halfWidth,adjust.x));
  adjust.y = Math.min(box.height / 2 + halfHeight,Math.max(box.height / 2 - halfHeight,adjust.y));
}

function placeAdjustImage(context, ratio, left, top) {
  // Maps stage CSS pixels (shifted by left/top) to output pixels; shared by the preview and the crop.
  context.setTransform(ratio,0,0,ratio,0,0);
  context.translate(adjust.x - left,adjust.y - top);
  context.rotate(adjust.turn * Math.PI / 2);
  context.scale(adjust.scale,adjust.scale);
  context.imageSmoothingQuality = "high";
  context.drawImage(adjust.image,-adjust.image.width / 2,-adjust.image.height / 2);
}

function drawAdjust() {
  adjust.frame = 0;
  const canvas = $("adjust-canvas");
  const box = canvas.getBoundingClientRect(), ratio = globalThis.devicePixelRatio || 1;
  const width = Math.round(box.width * ratio), height = Math.round(box.height * ratio);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const context = canvas.getContext("2d");
  context.setTransform(1,0,0,1,0,0);
  context.clearRect(0,0,width,height);
  if (adjust.image) placeAdjustImage(context,ratio,0,0);
}

function redrawAdjust() {
  if (adjust.image && !adjust.frame) adjust.frame = requestAnimationFrame(drawAdjust);
}

function zoomAdjust(factor, x, y) {
  const scale = Math.min(adjust.max,Math.max(adjust.min,adjust.scale * factor));
  adjust.x = x + (adjust.x - x) * scale / adjust.scale;
  adjust.y = y + (adjust.y - y) * scale / adjust.scale;
  adjust.scale = scale;
  clampAdjust();
  redrawAdjust();
}

function cropAdjustGuide() {
  const stage = $("adjust-canvas").getBoundingClientRect(), guide = $("adjust-guide").getBoundingClientRect();
  // Crop at the photo's own resolution (never below the on-screen size), capped for OCR speed.
  const ratio = Math.max(1,Math.min(1 / adjust.scale,3000 / Math.max(guide.width,guide.height)));
  const crop = document.createElement("canvas");
  crop.width = Math.max(1,Math.round(guide.width * ratio));
  crop.height = Math.max(1,Math.round(guide.height * ratio));
  const context = crop.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0,0,crop.width,crop.height);
  placeAdjustImage(context,ratio,guide.left - stage.left,guide.top - stage.top);
  return crop;
}

function releaseAdjustImage() {
  adjust.image?.close?.();
  adjust.image = null;
  adjust.pointers.clear();
  drawAdjust();
  updateAdjustControls();
}

function closeAdjust() {
  ++adjust.request;
  adjust.queue = [];
  adjust.total = 0;
  releaseAdjustImage();
  $("adjust-panel").hidden = true;
  updateCaptureActions();
}

function startAdjust(files) {
  if (!catalog || busy || !files.length) return;
  closeCamera();
  closeAdjust();
  for (const card of document.querySelectorAll("#results .candidate:not(:has(.options))")) card.remove();
  adjust.queue = [...files];
  adjust.total = files.length;
  showNextAdjust();
}

async function showNextAdjust() {
  releaseAdjustImage();
  const file = adjust.queue[0];
  if (!file) {
    closeAdjust();
    return;
  }
  const request = ++adjust.request;
  $("adjust-panel").hidden = false;
  let image;
  try {
    image = await decodePhoto(file);
  } catch {
    if (request !== adjust.request) return;
    adjust.queue.shift();
    showResult(file.name,"사진을 읽지 못했습니다. JPG나 PNG로 올려 주세요.");
    return showNextAdjust();
  }
  if (request !== adjust.request) {
    image.close?.();
    return;
  }
  adjust.image = image;
  adjust.turn = 0;
  fitAdjust();
  drawAdjust();
  updateAdjustControls();
  const position = adjust.total > 1 ? "사진 " + (adjust.total - adjust.queue.length + 1) + " / " + adjust.total : "";
  status("photo-status",position);
  $("adjust-canvas").focus({preventScroll:true});
}

async function scanAdjusted(useGuide) {
  if (busy || !adjust.image) return;
  const file = adjust.queue.shift();
  const guide = useGuide ? cropAdjustGuide() : null;
  releaseAdjustImage();
  const finished = await scan([file],guide);
  if ($("adjust-panel").hidden) return;
  if (!finished) adjust.queue.unshift(file);  // A stopped photo comes back so it can be lined up again.
  showNextAdjust();
}

function bindAdjustGestures() {
  const canvas = $("adjust-canvas");
  canvas.addEventListener("pointerdown",event => {
    if (!adjust.image) return;
    canvas.setPointerCapture(event.pointerId);
    adjust.pointers.set(event.pointerId,canvasPoint(event));
  });
  canvas.addEventListener("pointermove",event => {
    const before = adjust.pointers.get(event.pointerId);
    if (!before) return;
    const now = canvasPoint(event);
    const other = [...adjust.pointers].find(([id]) => id !== event.pointerId)?.[1];
    adjust.pointers.set(event.pointerId,now);
    if (other) {
      // Pinch: follow the midpoint and scale by the change in finger distance.
      const span = Math.hypot(before.x - other.x,before.y - other.y);
      adjust.x += (now.x - before.x) / 2;
      adjust.y += (now.y - before.y) / 2;
      if (span > 0) zoomAdjust(Math.hypot(now.x - other.x,now.y - other.y) / span,(now.x + other.x) / 2,(now.y + other.y) / 2);
    } else {
      adjust.x += now.x - before.x;
      adjust.y += now.y - before.y;
    }
    clampAdjust();
    redrawAdjust();
  });
  for (const type of ["pointerup","pointercancel"]) {
    canvas.addEventListener(type,event => adjust.pointers.delete(event.pointerId));
  }
  canvas.addEventListener("wheel",event => {
    if (!adjust.image) return;
    event.preventDefault();
    const point = canvasPoint(event);
    zoomAdjust(Math.exp(-event.deltaY * 0.0015),point.x,point.y);
  },{passive:false});
  canvas.addEventListener("keydown",event => {
    if (!adjust.image) return;
    const box = canvas.getBoundingClientRect();
    const move = {ArrowLeft:[-20,0],ArrowRight:[20,0],ArrowUp:[0,-20],ArrowDown:[0,20]}[event.key];
    const zoom = {"+":1.2,"=":1.2,"-":1 / 1.2}[event.key];
    if (move) {
      adjust.x += move[0];
      adjust.y += move[1];
      clampAdjust();
      redrawAdjust();
    } else if (zoom) {
      zoomAdjust(zoom,box.width / 2,box.height / 2);
    } else if (event.key === "Enter") {
      scanAdjusted(true);
    } else {
      return;
    }
    event.preventDefault();
  });
  new ResizeObserver(() => { clampAdjustIfShown(); redrawAdjust(); }).observe(canvas);
}

function clampAdjustIfShown() {
  if (adjust.image && !$("adjust-panel").hidden) clampAdjust();
}

function readSheet(workbook, name) {
  const grid = XLSX.utils.sheet_to_json(workbook.Sheets[name], {header:1, defval:null, raw:true});
  const headerRow = grid.findIndex(row => [fields.id,fields.rfid,fields.g2b].every(field => row.includes(field)));
  if (headerRow === -1) return null;
  const headers = grid[headerRow];
  const col = Object.fromEntries(Object.entries(fields).map(([key,field]) => [key,headers.indexOf(field)]));
  const records = [];
  for (const [offset, cells] of grid.slice(headerRow + 1).entries()) {
    const id = normalize(cells[col.id]), rfid = normalize(cells[col.rfid]), g2b = normalize(cells[col.g2b]);
    if (!id && !rfid && !g2b) continue;
    records.push({key:id || rfid || name + ":" + offset, headers, cells,
      name:cells[col.name] || cells[col.spec], spec:cells[col.spec],
      id:cells[col.id], rfid:cells[col.rfid], g2b:cells[col.g2b],
      location:cells[col.location], price:cells[col.price]});
  }
  return {headers,records};
}

function buildCatalog(workbook) {
  for (const name of workbook.SheetNames) {
    const sheet = readSheet(workbook,name);
    if (!sheet?.records.length) continue;
    const indexes = {id:new Map(),rfid:new Map(),g2b:new Map()};
    for (const record of sheet.records) {
      for (const kind of Object.keys(indexes)) {
        const value = normalize(record[kind]);
        if (!value) continue;
        if (!indexes[kind].has(value)) indexes[kind].set(value, []);
        indexes[kind].get(value).push(record);
      }
    }
    return {indexes, headers:sheet.headers, count:sheet.records.length, name};
  }
  throw new Error("물품고유번호, RFID 관리번호, G2B목록번호 열이 있는 엑셀을 선택하세요.");
}

// Nothing works without the source, so point to the setting instead of leaving disabled buttons.
function sourceFailed(message) {
  status("source-status",message,"error");
  if (catalog) return;
  $("settings").open = true;
  status("photo-status","원본 엑셀이 없습니다. 아래 설정에서 선택하세요.","error");
}

async function loadDefaultSource() {
  status("source-status","불러오는 중…");
  try {
    // no-cache revalidates, so a replaced catalog is picked up on the next visit.
    const response = await fetch(defaultSource,{cache:"no-cache"});
    if (!response.ok) throw new Error("기본 원본 없음");
    const file = new File([await response.blob()],"catalog.xlsx");
    if (catalog || busy) return;  // The user already picked another file.
    await loadSource(file,true);
  } catch {
    if (!catalog && !busy) sourceFailed("기본 원본 엑셀을 불러오지 못했습니다.");
  }
}

async function loadSource(file, builtIn = false) {
  if (!file || busy) return;
  setBusy(true);
  status("source-status","불러오는 중…");
  try {
    if (!globalThis.XLSX) throw new Error("엑셀 처리 모듈을 불러오지 못했습니다. 인터넷 연결을 확인하고 새로고침하세요.");
    if (!/\.xlsx$/i.test(file.name)) throw new Error(".xlsx 형식의 파일을 선택하세요.");
    catalog = buildCatalog(XLSX.read(await file.arrayBuffer(), {cellDates:true}));
    // Start downloading OCR in the background so the first photo does not wait for it.
    getWorker().catch(() => { /* scan() retries and reports the failure. */ });
    $("results").replaceChildren();
    status("source-status",(builtIn ? catalog.name : file.name) + " · " + catalog.count.toLocaleString("ko-KR") + "건");
    status("photo-status","");
  } catch (error) {
    sourceFailed(error.message + (catalog ? " 이전 원본을 계속 사용합니다." : ""));
  } finally {
    setBusy(false);
  }
}

// Every 물품고유번호 is M + 9 digits, every RFID KKR-GAM- + 10 digits, every G2B number 8-8 digits.
// The label prints "KKR-GAM-… / M… / 부서": without "/" OCR drops it or reads it as a digit,
// gluing the RFID and the id together so neither is found.
const ocrCharacters = "0123456789AGKMR-/";
const prefixes = {id:"M",rfid:"KKRGAM",g2b:""};

function oneDigitAway(key, start) {
  const keys = [];
  for (let i = start; i < key.length; i++) {
    for (const digit of "0123456789") if (digit !== key[i]) keys.push(key.slice(0,i) + digit + key.slice(i + 1));
  }
  return keys;
}

function identify(text, indexes) {
  const source = text.normalize("NFKC").toUpperCase();
  const dash = "[\\s.‐‑–—−-]*";
  const digits = (length) => "(?:[0-9OILZSB]" + dash + "){" + (length - 1) + "}[0-9OILZSB]";
  const numbers = value => normalize(value).replace(/[OILZSB]/g,char => ({O:"0",I:"1",L:"1",Z:"2",S:"5",B:"8"})[char]);
  // Digit lookarounds instead of \b: a stray letter stuck to a number must not hide it.
  // The id pattern skips the "M" of "GAM" so an RFID is never read as an id.
  const patterns = {
    id:new RegExp("(?<![0-9]|GA)M" + dash + "(" + digits(9) + ")(?![0-9])","g"),
    rfid:new RegExp("KKR" + dash + "GAM" + dash + "(" + digits(10) + ")(?![0-9])","g"),
    g2b:new RegExp("(?<![0-9])(" + digits(8) + ")" + dash + "(" + digits(8) + ")(?![0-9])","g")
  };
  const read = {}, found = {};
  for (const [kind,pattern] of Object.entries(patterns)) {
    read[kind] = [...new Set([...source.matchAll(pattern)].map(match => prefixes[kind] + numbers(match.slice(1).join(""))))];
    found[kind] = [...new Set(read[kind].flatMap(key => indexes[kind].get(key) || []))];
  }
  const exact = [...new Set([...found.id,...found.rfid])];
  // Two independent numbers naming the same item.
  const confirmed = found.id.filter(record => found.rfid.includes(record));
  if (exact.length) {
    const agrees = !found.g2b.length || found.g2b.includes(exact[0]);
    return {records:exact,exact,confirmed,near:[],read,found,auto:exact.length === 1 && agrees};
  }
  // A well-formed number missing from the catalog is likely one misread digit: offer its neighbours, never auto-add.
  const near = new Set();
  for (const kind of ["id","rfid"]) {
    for (const key of read[kind]) {
      for (const variant of oneDigitAway(key,prefixes[kind].length)) {
        for (const record of indexes[kind].get(variant) || []) near.add(record);
      }
    }
  }
  const nearList = [...near].sort((a,b) => found.g2b.includes(b) - found.g2b.includes(a));
  return {records:[...nearList,...found.g2b.filter(record => !near.has(record))],exact,confirmed,near:nearList,read,found,auto:false};
}

function setUnsaved(count) {
  unsaved = count;
  try {
    localStorage.setItem(unsavedKey,String(count));
  } catch { /* Only the reminder is lost. */ }
  renderBackup();
}

function persist(changes = 1) {
  try {
    localStorage.setItem(storageKey,JSON.stringify([...rows.values()]));
  } catch {
    status("photo-status","브라우저에 저장하지 못했습니다. 끝내기 전에 엑셀을 저장하세요.","error");
  }
  setUnsaved(unsaved + changes);
  autoSave();
}

function add(record) {
  if (rows.has(record.key)) return false;
  rows.set(record.key,record);
  renderRoster();
  persist();
  return true;
}

function renderRoster() {
  $("count").textContent = rows.size.toLocaleString("ko-KR");
  $("empty").hidden = rows.size > 0;
  $("export").hidden = $("roster-table").hidden = rows.size === 0;
  const fragment = document.createDocumentFragment();
  for (const record of rows.values()) {
    const tr = document.createElement("tr");
    const amount = typeof record.price === "number" ? record.price.toLocaleString("ko-KR") + "원" : record.price;
    for (const value of [record.name,record.id,record.g2b,record.location,amount]) tr.insertCell().textContent = value ?? "";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "삭제";
    remove.setAttribute("aria-label", (record.id || record.name || "항목") + " 삭제");
    remove.addEventListener("click",() => {
      rows.delete(record.key);
      persist();
      renderRoster();
    });
    tr.insertCell().append(remove);
    fragment.append(tr);
  }
  $("roster").replaceChildren(fragment);
}

function showResult(label, message, records = [], onAdd = null) {
  const section = document.createElement("div");
  section.className = "candidate";
  const caption = document.createElement("p");
  caption.textContent = [label,message].filter(Boolean).join(" · ");
  section.append(caption);
  const options = document.createElement("div");
  options.className = "options";
  if (records.length) section.append(options);
  for (const record of records) {
    const option = document.createElement("div");
    option.className = "option";
    const info = document.createElement("span");
    info.textContent = [record.name,record.id,record.rfid,record.location].filter(Boolean).join(" · ");
    const button = document.createElement("button");
    button.type = "button";
    const update = () => {
      button.disabled = rows.has(record.key);
      button.textContent = button.disabled ? "추가됨" : "추가";
    };
    update();
    button.addEventListener("click",() => {
      add(record);
      update();
      if (!onAdd) return;
      section.remove();  // One photo is one item, so its question is settled.
      onAdd(record);
    });
    option.append(info,button);
    options.append(option);
  }
  $("results").prepend(section);
}

$("lookup").addEventListener("submit",event => {
  event.preventDefault();
  const query = normalize($("query").value);
  const {indexes} = catalog;
  const matches = indexes.id.get(query) || indexes.rfid.get(query) || indexes.g2b.get(query) || [];
  $("lookup-result")?.remove();
  showResult($("query").value.trim(), matches.length ? matches.length + "건" : "일치하는 물품이 없습니다.", matches);
  $("results").firstChild.id = "lookup-result";
});

async function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const base = "https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/";
      if (!globalThis.Tesseract) {
        await new Promise((resolve,reject) => {
          const script = document.createElement("script");
          script.src = base + "tesseract.min.js";
          script.onload = resolve;
          script.onerror = () => {script.remove(); reject(new Error("OCR 모듈 로딩 실패"));};
          document.head.append(script);
        });
      }
      const worker = await Tesseract.createWorker("eng",1,{workerPath:base + "worker.min.js",
        corePath:"https://cdn.jsdelivr.net/npm/tesseract.js-core@6.0.0",
        langPath:"https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int"});
      // Labels only need M…, KKR-GAM-… and ########-######## numbers; fewer allowed characters means fewer misreads.
      await worker.setParameters({tessedit_pageseg_mode:"11",tessedit_char_whitelist:ocrCharacters});
      return worker;
    })().catch(error => { workerPromise = null; throw error; });
  }
  return workerPromise;
}

async function decodePhoto(file) {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file);
    } catch {
      // Some devices can display image files that their bitmap decoder rejects.
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Grayscale, contrast 1.45 and optional resizing, done on pixels so it works where canvas filters do not.
function enhance(source, scale = 1) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1,Math.round(source.width * scale));
  canvas.height = Math.max(1,Math.round(source.height * scale));
  const context = canvas.getContext("2d",{willReadFrequently:true});
  context.imageSmoothingQuality = "high";
  context.drawImage(source,0,0,canvas.width,canvas.height);
  const image = context.getImageData(0,0,canvas.width,canvas.height), data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    const value = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2] - 128) * 1.45 + 128;
    data[i] = data[i + 1] = data[i + 2] = value;
  }
  context.putImageData(image,0,0);
  return canvas;
}

function rotated(source, angle) {
  const canvas = document.createElement("canvas");
  const swapped = angle % 180 !== 0;
  canvas.width = swapped ? source.height : source.width;
  canvas.height = swapped ? source.width : source.height;
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0,0,canvas.width,canvas.height);
  context.translate(canvas.width / 2,canvas.height / 2);
  context.rotate(angle * Math.PI / 180);
  context.drawImage(source,-source.width / 2,-source.height / 2);
  return canvas;
}

// A label is a table of five rows between six printed rules. The bottom row holds
// "KKR-GAM-########## / M######### / 부서", and one row is far easier to read than the whole table.
function findRules(label) {
  const height = 400, width = Math.max(1,Math.round(label.width * height / label.height));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d",{willReadFrequently:true});
  context.drawImage(label,0,0,width,height);
  const {data} = context.getImageData(0,0,width,height);
  const from = Math.round(width * 0.15), to = Math.round(width * 0.85), brightness = [];
  for (let y = 0; y < height; y++) {
    let sum = 0;
    for (let x = from; x < to; x++) {
      const i = (y * width + x) * 4;
      sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
    brightness.push(sum / (to - from));
  }
  // A rule is a row of pixels clearly darker than the paper right above and below it.
  const dips = [];
  for (let y = 3; y < height - 3; y++) {
    if (brightness[y] !== Math.min(...brightness.slice(Math.max(0,y - 6),y + 7))) continue;
    const above = Math.max(...brightness.slice(Math.max(0,y - 9),y)), below = Math.max(...brightness.slice(y + 1,y + 10));
    dips.push({y:y / height,depth:(above + below) / 2 - brightness[y]});
  }
  const deepest = Math.max(0,...dips.map(dip => dip.depth));
  const lines = dips.filter(dip => dip.depth > 25 && dip.depth > deepest * 0.45).map(dip => dip.y);
  let rules = [];
  for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
    const gap = lines[j] - lines[i], run = [lines[i],lines[j]];
    if (gap < 0.09 || gap > 0.24) continue;
    for (const line of lines.slice(j + 1)) if (Math.abs(line - run.at(-1) - gap) < gap * 0.17) run.push(line);
    if (run.length > rules.length) rules = run;
  }
  return rules.length >= 5 ? rules : null;
}

function cutBottomRow(label, rules, height) {
  const gap = (rules.at(-1) - rules[0]) / (rules.length - 1);
  const top = (rules.at(-2) + gap * 0.1) * label.height, bottom = (rules.at(-1) - gap * 0.08) * label.height;
  const left = label.width * 0.02, width = label.width * 0.6;  // The rest of the row is Korean text.
  const row = document.createElement("canvas");
  row.width = Math.max(1,Math.round(width));
  row.height = Math.max(1,Math.round(bottom - top));
  row.getContext("2d").drawImage(label,left,top,width,bottom - top,0,0,row.width,row.height);
  const clean = enhance(row,height / row.height), padded = document.createElement("canvas");
  padded.width = clean.width + 30;
  padded.height = clean.height + 24;
  const context = padded.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0,0,padded.width,padded.height);
  context.drawImage(clean,15,12);
  return padded;
}

function parseBottomRow(text) {
  const [first,second] = text.replace(/\s/g,"").split("/");
  const rfid = first?.match(/(\d{8,12})$/)?.[1], id = second?.match(/^M?(\d{6,10})$/)?.[1];
  // Zeros are the digits OCR drops most, and every id starts with a run of them.
  return rfid && id ? {rfid,id:id.replace(/^0+/,"").padStart(9,"0")} : null;
}

// Number of wrong, missing or extra digits, counted up to 4.
function digitErrors(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 3) return 4;
  let previous = Array.from({length:b.length + 1},(_,i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current.push(Math.min(previous[j] + 1,current[j - 1] + 1,previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    previous = current;
  }
  return Math.min(4,previous[b.length]);
}

// Finds the item that explains both numbers of the bottom row over all readings.
// Ids and RFIDs of neighbouring items run in parallel, so a digit that fits one item nearly fits the next:
// the item counts as settled only when every other item needs clearly more misread digits.
function matchBottomRow(readings, indexes) {
  let best = null, bestErrors = Infinity, nextErrors = Infinity;
  for (const [key,records] of indexes.rfid) {
    const rfid = key.slice(6);
    for (const record of records) {
      const id = normalize(record.id).slice(1);
      let errors = 0;
      for (const reading of readings) errors += digitErrors(reading.rfid,rfid) + digitErrors(reading.id,id);
      errors /= readings.length;
      if (errors < bestErrors) {
        nextErrors = bestErrors;
        bestErrors = errors;
        best = record;
      } else if (errors < nextErrors) nextErrors = errors;
    }
  }
  if (!best || bestErrors > 3) return null;
  const rfid = normalize(best.rfid).slice(6), id = normalize(best.id).slice(1);
  const settled = readings.some(reading => reading.id === id) && readings.some(reading => digitErrors(reading.rfid,rfid) <= 2)
    && nextErrors - bestErrors >= 1.5;
  return {record:best,settled};
}

// One recognition run. Stopping frees the screen at once; an OCR call already under way
// finishes in the background and its result is ignored.
let currentRun = null;
function startRun() {
  let reject;
  const stopped = new Promise((_,fail) => { reject = fail; });
  stopped.catch(() => { /* Nobody may be waiting when the run is stopped. */ });
  const run = {
    stopped:false,
    stop() {
      run.stopped = true;
      reject(new Error("멈춤"));
    },
    // Runs one piece of work unless the run is stopped before or during it.
    wait:work => run.stopped ? stopped : Promise.race([stopped,work()])
  };
  return run;
}

const stepNames = {prepare:"준비",label:"라벨",ocr:"번호",match:"엑셀",add:"추가"};
const runningTexts = {prepare:"인식 준비 중…",label:"라벨 찾는 중…",ocr:"번호 읽는 중…"};
const stepStates = {wait:["","대기"],running:["","진행 중"],done:["✓","성공"],same:["✓","이미 있음"],warn:["!","확인 필요"],fail:["✕","실패"],skip:["–","건너뜀"],none:["–","못 찾음"],stop:["–","멈춤"]};
const kindNames = {id:"고유번호",rfid:"RFID",g2b:"G2B"};

const progress = {
  photo:0,
  prefix:"",
  start(prefix = "") {
    this.photo++;
    this.prefix = prefix;
    $("progress").replaceChildren(...Object.entries(stepNames).map(([key,label]) => {
      const item = document.createElement("li");
      item.id = "step-" + key;
      const mark = document.createElement("span"), title = document.createElement("span"), state = document.createElement("span");
      mark.className = "step-mark";
      mark.setAttribute("aria-hidden","true");
      title.textContent = label;
      state.className = "sr";
      item.append(mark,title,state);
      return item;
    }));
    $("progress-details").replaceChildren();
    $("progress-attempts").replaceChildren();
    $("progress-log").hidden = $("progress").hidden = false;
    for (const key of Object.keys(stepNames)) this.step(key,"wait");
    return this.photo;
  },
  // The row shows only the outcome of each step; the reason goes under "자세히".
  step(key, state, detail = "") {
    const item = $("step-" + key), [mark,text] = stepStates[state];
    item.className = "step " + state;
    item.querySelector(".step-mark").textContent = mark;
    item.querySelector(".sr").textContent = text;
    let line = $("detail-" + key);
    if (detail && state !== "running") {
      if (!line) {
        line = document.createElement("li");
        line.id = "detail-" + key;
        $("progress-details").append(line);
      }
      line.textContent = stepNames[key] + ": " + detail;
    } else line?.remove();
    const message = this.prefix + runningTexts[key];
    if (state === "running" && $("photo-status").textContent !== message) status("photo-status",message);
  },
  attempt(text) {
    const item = document.createElement("li");
    item.textContent = text;
    $("progress-attempts").append(item);
  },
  // Whatever was under way failed; the steps after it never ran.
  stop(detail, state = "fail") {
    let failed = false;
    for (const key of Object.keys(stepNames)) {
      const current = $("step-" + key).classList;
      if (current.contains("running") && !failed) {
        failed = true;
        this.step(key,state,detail);
      } else if (current.contains("running") || current.contains("wait")) this.step(key,"skip");
    }
  }
};

function nextPaint() {
  // Label detection blocks the page, so let the current step show first. The timer covers hidden tabs.
  return Promise.race([new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve))),
    new Promise(resolve => setTimeout(resolve,60))]);
}

function formatNumber(kind, key) {
  if (kind === "rfid") return "KKR-GAM-" + key.slice(6);
  return kind === "g2b" ? key.slice(0,8) + "-" + key.slice(8) : key;
}

function describeRead(read, kinds = ["id","rfid","g2b"]) {
  return kinds.map(kind => kindNames[kind] + " " + (read[kind].length
    ? read[kind].slice(0,2).map(key => formatNumber(kind,key)).join(", ") + (read[kind].length > 2 ? " 외 " + (read[kind].length - 2) + "개" : "")
    : "못 읽음")).join(" · ");
}

function describeAttempt(method, attempt, accepted) {
  const kinds = Object.keys(kindNames).filter(kind => attempt.read[kind].length);
  if (!kinds.length) return method + " → 번호 못 읽음";
  const result = accepted ? "엑셀과 일치" : attempt.exact.length ? "엑셀에 있지만 확정하지 못함"
    : attempt.found.g2b.length ? "G2B 번호만 일치" : "엑셀에 없음";
  return method + " → " + describeRead(attempt.read,kinds) + " → " + result;
}

function reportMatch(record, attempt) {
  const kinds = ["id","rfid","g2b"].filter(kind => kind === "id" || attempt.read[kind].length || record[kind]);
  const agreed = kinds.filter(kind => attempt.found[kind].includes(record));
  progress.step("ocr","done",describeRead(attempt.read,kinds));
  progress.step("match","done",record.name + " · " + agreed.map(kind => kindNames[kind]).join(", ") + " 일치");
}

// Explains an unsettled photo step by step and returns the message for the result list.
function reportReview({records,read,exact,near}) {
  const readAny = read.id.length || read.rfid.length || read.g2b.length;
  if (!readAny) {
    progress.step("ocr","fail","번호를 읽지 못했습니다.");
    progress.step("match","skip");
    progress.step("add","skip");
    return "번호를 읽지 못했습니다. 글자가 또렷할 때 다시 찍어 보세요.";
  }
  progress.step("ocr",read.id.length || read.rfid.length ? "done" : "warn",describeRead(read));
  if (!records.length) {
    progress.step("match","fail","읽은 번호가 엑셀에 없습니다.");
    progress.step("add","skip");
    return "엑셀에 없는 번호입니다. " + describeRead(read,Object.keys(kindNames).filter(kind => read[kind].length));
  }
  if (exact.length) progress.step("match","warn","읽은 번호들이 서로 다른 물품을 가리킵니다.");
  else if (near.length) progress.step("match","fail","읽은 번호가 엑셀에 없습니다. 번호가 비슷한 물품이 " + near.length + "건 있습니다.");
  else progress.step("match","warn","G2B 번호만 일치합니다. 같은 번호의 물품이 " + records.length + "건 있습니다.");
  progress.step("add","warn","직접 선택해야 합니다.");
  return "맞는 물품을 선택하세요.";
}

// Sets the page mode with every call: a stopped run may have left another one behind.
// "11" finds scattered text anywhere, "7" reads a single line.
async function ocr(worker, input, mode) {
  await worker.setParameters({tessedit_pageseg_mode:mode});
  return worker.recognize(input);
}

async function readPhoto(file, worker, indexes, guide, run) {
  const read = {id:new Set(),rfid:new Set(),g2b:new Set()};
  let attempts = 0;
  const rank = new Map();  // record -> 0 exact, 1 one digit away, 2 same G2B number
  const exactMatches = new Set();
  const votes = new Map();
  let rowSuggestion = null;  // The likeliest item by the number row, when it was not certain enough.
  const judge = attempt => {
    for (const record of attempt.records) {
      const level = attempt.exact.includes(record) ? 0 : attempt.near.includes(record) ? 1 : 2;
      rank.set(record,Math.min(rank.get(record) ?? 2,level));
    }
    for (const record of attempt.exact) exactMatches.add(record);
    // 물품고유번호 and RFID agreeing in one reading settles it, whatever earlier readings said.
    if (attempt.confirmed.length === 1) return {...attempt,records:attempt.confirmed,auto:true};
    if (!attempt.auto) return null;
    // Otherwise a single match counts when nothing contradicts it, or when it is read twice
    // (so one earlier misread no longer blocks it).
    const record = attempt.records[0];
    if (rowSuggestion && rowSuggestion !== record) return null;
    votes.set(record,(votes.get(record) || 0) + 1);
    return exactMatches.size === 1 || votes.get(record) >= 2 ? attempt : null;
  };
  const recognize = async (input, method) => {
    progress.step("ocr","running",++attempts + "번째 시도 · " + method);
    const {data} = await run.wait(() => ocr(worker,input,"11"));
    const attempt = identify(data.text,indexes);
    for (const kind of Object.keys(read)) for (const key of attempt.read[kind]) read[kind].add(key);
    const accepted = judge(attempt);
    progress.attempt(describeAttempt(method,attempt,accepted));
    return accepted;
  };
  const readBottomRow = async (label, method) => {
    const rules = findRules(label);
    if (!rules) return null;
    progress.step("ocr","running");
    const readings = [];
    for (const [index,height] of [44,60,80,32].entries()) {
      const {data} = await run.wait(() => ocr(worker,cutBottomRow(label,rules,height),"7"));
      const reading = parseBottomRow(data.text);
      if (reading) readings.push(reading);
      const exact = reading && indexes.id.get("M" + reading.id)?.find(record => normalize(record.rfid) === "KKRGAM" + reading.rfid);
      if (exact) {
        readings.splice(0,readings.length,reading);
        break;
      }
      if (index === 1 && !readings.length) break;  // Upside down, or not a label.
    }
    const match = readings.length ? matchBottomRow(readings,indexes) : null;
    const keys = {id:[...new Set(readings.map(reading => "M" + reading.id))],rfid:[...new Set(readings.map(reading => "KKRGAM" + reading.rfid))],g2b:[]};
    const found = Object.fromEntries(Object.entries(keys).map(([kind,list]) => [kind,list.flatMap(key => indexes[kind].get(key) || [])]));
    const attempt = {read:keys,found,records:[],exact:[],confirmed:[],near:[],auto:false};
    for (const kind of Object.keys(read)) for (const key of keys[kind]) read[kind].add(key);
    if (match) {
      attempt.records = [match.record];
      if (match.settled) Object.assign(attempt,{exact:attempt.records,confirmed:attempt.records,auto:true});
      else {
        attempt.near = attempt.records;
        rowSuggestion = match.record;
      }
    }
    const accepted = judge(attempt);
    progress.attempt(describeAttempt(method,attempt,accepted));
    return accepted;
  };
  const readDetectedLabels = async (source, place) => {
    let labels;
    progress.step("label","running",place + "에서 찾는 중");
    await run.wait(nextPaint);
    try {
      labels = typeof labelRegion === "undefined" ? [] : labelRegion.detect(source);
    } catch {
      // A failed optional crop should still allow full-image OCR.
      labels = [];
    }
    if (labels.length) progress.step("label","done",place + "에서 라벨로 보이는 영역 " + labels.length + "개를 찾았습니다.");
    else progress.step("label","none",place + "에서 찾지 못해 이미지를 그대로 읽습니다.");
    for (const [index,label] of labels.entries()) {
      const name = "찾은 라벨 " + (index + 1);
      const turned = rotated(label,180);
      const row = await readBottomRow(label,name + " 번호 줄") || await readBottomRow(turned,name + " 뒤집어 번호 줄");
      if (row) return {found:labels.length,hit:row};
      // Small, far-away labels are enlarged so capitals come out roughly 30px tall.
      const scale = Math.min(3,Math.max(1,360 / label.height),2400 / Math.max(label.width,label.height));
      const clean = enhance(label,scale);
      // Rectified labels are always landscape, so the only unknown is upside down.
      const upright = await recognize(clean,name);
      if (upright) return {found:labels.length,hit:upright};
      const flipped = await recognize(rotated(clean,180),name + " 뒤집기");
      if (flipped) return {found:labels.length,hit:flipped};
    }
    return {found:labels.length};
  };
  let guideLabels = 0;
  if (guide) {
    const detected = await readDetectedLabels(guide,"안내선 안");
    if (detected.hit) return detected.hit;
    guideLabels = detected.found;
    const direct = await recognize(enhance(guide,Math.min(1,2400 / Math.max(guide.width,guide.height))),"안내선 안 전체");
    if (direct) return direct;
  }
  if (!guideLabels) progress.step("label","running","사진을 여는 중");
  const image = await decodePhoto(file);
  try {
    await run.wait(nextPaint);
    // The photo was framed by the guide: when labels were already found and read there, looking for them again repeats the work.
    if (!guideLabels) {
      const detected = await readDetectedLabels(image,"사진 전체");
      if (detected.hit) return detected.hit;
    }
    const angles = image.width < image.height ? [0,90,270,180] : [0,180,90,270];
    const prepared = enhance(image,Math.min(1.8,2400 / Math.max(image.width,image.height)));
    for (const angle of angles) {
      const attempt = await recognize(angle ? rotated(prepared,angle) : prepared,"사진 전체" + (angle ? " " + angle + "° 회전" : ""));
      if (attempt) return attempt;
    }
    return {records:[...rank].sort((a,b) => a[1] - b[1]).map(([record]) => record),auto:false,
      read:Object.fromEntries(Object.entries(read).map(([kind,keys]) => [kind,[...keys]])),
      exact:[...exactMatches],near:[...rank].filter(([,level]) => level === 1).map(([record]) => record)};
  } finally {
    image.close?.();
  }
}

async function scan(files, guide = null, source = "") {
  if (!catalog || busy || !files.length) return;
  const run = currentRun = startRun();
  setBusy(true);
  $("scan-stop").hidden = false;
  const many = files.length > 1;
  // A gallery batch arrives one photo at a time; its failures must outlive the next photo's message.
  const listFailures = many || adjust.total > 1;
  let added = 0, duplicates = 0, review = 0, message = "", tone = "";
  try {
    const prefix = index => many ? (index + 1) + " / " + files.length + " · " : "";
    progress.start(prefix(0));
    progress.step("prepare","running");
    const worker = await run.wait(getWorker);
    for (const [index,file] of files.entries()) {
      const photo = index ? progress.start(prefix(index)) : progress.photo;
      progress.step("prepare","done",source);
      if (photoUrl) URL.revokeObjectURL(photoUrl);
      photoUrl = URL.createObjectURL(file);
      $("preview").src = photoUrl;
      $("preview").hidden = false;
      try {
        const outcome = await readPhoto(file,worker,catalog.indexes,index === 0 ? guide : null,run);
        const {records,auto} = outcome;
        if (auto) {
          const record = records[0];
          reportMatch(record,outcome);
          const isNew = add(record);
          progress.step("add",isNew ? "done" : "same",isNew ? "" : "이미 명단에 있습니다.");
          if (isNew) added++; else duplicates++;
          message = (isNew ? "추가됨 · " : "이미 있음 · ") + record.name + " · " + record.id;
          tone = "success";
        } else {
          review++;
          message = reportReview(outcome);
          tone = records.length ? "" : "error";
          if (records.length || listFailures) showResult(file.name,records.length ? "" : message,records,record => {
            if (photo !== progress.photo) return;
            progress.step("add","done",record.name);
            status("photo-status","추가됨 · " + record.name + " · " + record.id,"success");
          });
        }
      } catch (error) {
        if (run.stopped) throw error;
        review++;
        message = "사진을 읽지 못했습니다. JPG나 PNG로 올려 주세요.";
        tone = "error";
        progress.stop("사진을 읽지 못했습니다.");
        if (listFailures) showResult(file.name,message);
      }
    }
    if (many) status("photo-status","추가 " + added + " · 중복 " + duplicates + " · 확인 필요 " + review,review ? "" : "success");
    else status("photo-status",message,tone);
  } catch {
    if (run.stopped) {
      progress.stop("","stop");
      status("photo-status","멈췄습니다." + (added ? " " + added + "건은 이미 추가됐습니다." : ""));
    } else {
      progress.stop("문자 인식 모듈을 불러오지 못했습니다.");
      status("photo-status","인식 준비에 실패했습니다. 인터넷 연결을 확인하세요.","error");
    }
  } finally {
    currentRun = null;
    $("scan-stop").hidden = true;
    setBusy(false);
  }
  return !run.stopped;
}

function rosterWorkbook() {
  if (!globalThis.XLSX) throw new Error("엑셀 처리 모듈을 불러오지 못했습니다.");
  const groups = new Map();
  for (const record of rows.values()) {
    const key = JSON.stringify(record.headers);
    if (!groups.has(key)) groups.set(key,[record.headers]);
    groups.get(key).push(record.cells);
  }
  // An emptied roster is saved as a sheet with headers only.
  if (!groups.size) groups.set("",[catalog?.headers || Object.values(fields)]);
  const workbook = XLSX.utils.book_new();
  for (const [i,grid] of [...groups.values()].entries()) {
    const sheet = XLSX.utils.aoa_to_sheet(grid,{cellDates:true,dateNF:"yyyy-mm-dd"});
    sheet["!cols"] = grid[0].map(header => ({wch:header === fields.spec ? 54 : 22}));
    sheet["!autofilter"] = {ref:sheet["!ref"]};
    XLSX.utils.book_append_sheet(workbook,sheet, i ? rosterSheet + " " + (i + 1) : rosterSheet);
  }
  return workbook;
}

function exportWorkbook() {
  if (!rows.size) return;
  try {
    const date = new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Seoul"}).format(new Date());
    XLSX.writeFile(rosterWorkbook(),"불용처리_대상명단_" + date + ".xlsx",{compression:true});
    setUnsaved(0);
    status("roster-status","");
  } catch (error) {
    status("roster-status",error.message,"error");
  }
}

// Adds the items of a roster file made by this app; items already listed are left as they are.
async function importRoster(file) {
  if (!globalThis.XLSX) throw new Error("엑셀 처리 모듈을 불러오지 못했습니다.");
  let sheets;
  try {
    const workbook = XLSX.read(await file.arrayBuffer(),{cellDates:true});
    // Checking the sheet name keeps the whole source catalog from being added by mistake.
    sheets = workbook.SheetNames.filter(name => name.startsWith(rosterSheet)).map(name => readSheet(workbook,name)).filter(Boolean);
  } catch {
    throw new Error("파일을 읽지 못했습니다. 이 앱에서 저장한 명단 엑셀을 선택하세요.");
  }
  if (!sheets.length) throw new Error("명단 파일이 아닙니다. 이 앱에서 저장한 명단 엑셀을 선택하세요.");
  let added = 0, same = 0;
  for (const record of sheets.flatMap(sheet => sheet.records)) {
    // Row positions differ between files, so items without a number of their own are told apart by content.
    if (!normalize(record.id) && !normalize(record.rfid)) record.key = "cells:" + JSON.stringify(record.cells);
    if (rows.has(record.key)) same++;
    else {
      rows.set(record.key,record);
      added++;
    }
  }
  renderRoster();
  return {added,same};
}

async function loadRoster(file) {
  if (!file) return;
  try {
    const {added,same} = await importRoster(file);
    if (added) persist(added);
    status("roster-status",added + "건 불러옴" + (same ? " · " + same + "건은 이미 있음" : ""),"success");
  } catch (error) {
    status("roster-status",error.message,"error");
  }
  $("roster-card").scrollIntoView({block:"nearest"});
}

// Auto save: the browser remembers one file the user chose and rewrites it after every change.
// Chrome and Edge only (Android from version 132); elsewhere the button stays hidden.
const canAutoSave = "showSaveFilePicker" in globalThis && "indexedDB" in globalThis;
const auto = {handle:null,on:false,writing:false,again:false,savedAt:null};

function handleStore(mode, action) {
  return new Promise((resolve,reject) => {
    const open = indexedDB.open("inventory-label-files",1);
    open.onupgradeneeded = () => open.result.createObjectStore("handles");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result, transaction = db.transaction("handles",mode);
      const request = action(transaction.objectStore("handles"));
      transaction.oncomplete = () => { db.close(); resolve(request.result); };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  });
}

function renderBackup() {
  const button = $("auto-save"), paused = Boolean(auto.handle) && !auto.on;
  const pending = unsaved ? "저장 안 된 변경 " + unsaved + "건" : "";
  $("auto-row").hidden = !canAutoSave;
  button.textContent = auto.on ? "끄기" : "켜기";
  button.setAttribute("aria-label","자동 저장 " + button.textContent);
  $("auto-resume").hidden = !paused;
  if (auto.on) {
    status("backup-status",auto.writing || unsaved || !auto.savedAt ? "자동 저장 중…"
      : "자동 저장됨 " + auto.savedAt.toLocaleTimeString("ko-KR",{hour:"numeric",minute:"2-digit"}));
  } else status("backup-status",paused ? "자동 저장이 멈췄습니다." + (pending && " " + pending) : pending,paused ? "error" : "");
}

async function autoSave() {
  if (!auto.on) return;
  if (auto.writing) {
    auto.again = true;
    return;
  }
  auto.writing = true;
  try {
    do {
      auto.again = false;
      const bytes = XLSX.write(rosterWorkbook(),{type:"array",bookType:"xlsx",compression:true});
      // The file is replaced only on close(), so an interrupted write leaves the previous version.
      const writable = await auto.handle.createWritable();
      await writable.write(bytes);
      await writable.close();
    } while (auto.again && auto.on);
    auto.savedAt = new Date();
    auto.writing = false;
    setUnsaved(0);
  } catch (error) {
    auto.on = false;
    if (error.name === "NotFoundError") {
      await forgetAutoFile();
      status("roster-status","자동 저장 파일이 없어졌습니다. 설정에서 다시 켜세요.","error");
    } else status("roster-status","파일에 쓰지 못했습니다. 엑셀을 저장해 두세요.","error");
  } finally {
    auto.writing = false;
    renderBackup();
  }
}

async function forgetAutoFile() {
  auto.on = false;
  auto.handle = null;
  auto.savedAt = null;
  await handleStore("readwrite",store => store.delete("roster")).catch(() => {});
}

async function startAutoSave() {
  // The browser data was lost but the file was not: bring the items back before the file is rewritten.
  if (rosterMissing) {
    const file = await auto.handle.getFile();
    if (file.size) {
      const {added} = await importRoster(file);
      if (added) status("roster-status","파일에서 " + added + "건을 복원했습니다.","success");
    }
    rosterMissing = false;
  }
  auto.on = true;
  persist(0);
}

async function toggleAutoSave() {
  $("auto-save").disabled = $("auto-resume").disabled = true;
  try {
    if (auto.on) {
      await forgetAutoFile();
      status("roster-status","자동 저장을 껐습니다. 파일은 남아 있습니다.");
    } else if (auto.handle) {
      if (await auto.handle.requestPermission({mode:"readwrite"}) !== "granted") return;
      status("roster-status","");
      await startAutoSave();
    } else {
      auto.handle = await showSaveFilePicker({suggestedName:"불용처리_자동저장.xlsx",
        types:[{description:"엑셀",accept:{"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":[".xlsx"]}}]});
      rosterMissing = false;  // A newly chosen file has nothing to restore.
      status("roster-status","");
      await startAutoSave();
      await handleStore("readwrite",store => store.put(auto.handle,"roster"))
        .catch(() => status("roster-status","다시 열면 자동 저장을 새로 켜야 합니다."));
    }
  } catch (error) {
    if (error.name !== "AbortError") status("roster-status","자동 저장을 켜지 못했습니다. " + (error.name === "NotFoundError"
      ? "파일이 없어졌습니다. 설정에서 새로 켜세요." : "엑셀을 저장해 두세요."),"error");
    if (error.name === "NotFoundError") await forgetAutoFile();
  } finally {
    $("auto-save").disabled = $("auto-resume").disabled = false;
    renderBackup();
    $("roster-card").scrollIntoView({block:"nearest"});
  }
}

async function resumeAutoSave() {
  if (!canAutoSave) return;
  try {
    auto.handle = await handleStore("readonly",store => store.get("roster")) || null;
    if (auto.handle && await auto.handle.queryPermission({mode:"readwrite"}) === "granted") await startAutoSave();
  } catch { /* The button stays available to try again. */ }
  renderBackup();
}

function filePicker(inputId, dropId, handler) {
  const input = $(inputId), drop = $(dropId);
  input.addEventListener("change",() => {
    const files = [...input.files];
    input.value = "";
    handler(files);
  });
  drop.addEventListener("dragover",event => {
    event.preventDefault();
    if (!input.disabled) drop.classList.add("drag");
  });
  drop.addEventListener("dragleave",() => drop.classList.remove("drag"));
  drop.addEventListener("drop",event => {
    event.preventDefault();
    drop.classList.remove("drag");
    if (!input.disabled) handler([...event.dataTransfer.files]);
  });
}

filePicker("source","source-drop",files => loadSource(files[0]));
filePicker("photos","photo-drop",startAdjust);
$("camera-file").addEventListener("change",event => {
  const files = [...event.target.files];
  event.target.value = "";
  scan(files);
});
$("camera-open").addEventListener("click",() => openCamera());
$("camera-lens").addEventListener("click",switchLens);
$("camera-close").addEventListener("click",closeCamera);
$("camera-shot").addEventListener("click",captureLabel);
$("scan-stop").addEventListener("click",() => currentRun?.stop());
$("camera-video").addEventListener("loadedmetadata",updateCameraControls);
$("adjust-scan").addEventListener("click",() => scanAdjusted(true));
$("adjust-skip").addEventListener("click",() => scanAdjusted(false));
$("adjust-rotate").addEventListener("click",() => {
  if (!adjust.image) return;
  // Turn clockwise around the guide's center so the part already aligned stays under the guide.
  const box = $("adjust-canvas").getBoundingClientRect();
  const dx = adjust.x - box.width / 2, dy = adjust.y - box.height / 2;
  adjust.x = box.width / 2 - dy;
  adjust.y = box.height / 2 + dx;
  adjust.turn = (adjust.turn + 1) % 4;
  clampAdjust();
  redrawAdjust();
});
$("adjust-cancel").addEventListener("click",() => {
  closeAdjust();
  if (!busy) status("photo-status","");
});
bindAdjustGestures();
window.addEventListener("pagehide",closeCamera);
$("export").addEventListener("click",exportWorkbook);
for (const id of ["auto-save","auto-resume"]) $(id).addEventListener("click",toggleAutoSave);
filePicker("roster-file","roster-drop",files => loadRoster(files[0]));
renderRoster();
renderBackup();
resumeAutoSave();
loadDefaultSource();
