"use strict";

const $ = id => document.getElementById(id);
const fields = {id:"물품고유번호", rfid:"RFID 관리번호", g2b:"G2B목록번호",
  name:"G2B물품분류명", spec:"G2B목록명", location:"설치장소", price:"취득금액"};
const storageKey = "inventory-label-roster-v1";
const rows = new Map();
let catalog, busy = false, workerPromise, photoUrl;
let cameraStream, openingCamera = false, capturing = false, cameraRequest = 0;
try {
  for (const record of JSON.parse(localStorage.getItem(storageKey) || "[]")) rows.set(record.key, record);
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
}

function updateCameraControls() {
  $("camera-open").disabled = busy || !catalog || openingCamera || Boolean(cameraStream);
  $("camera-file").disabled = busy || !catalog || openingCamera || Boolean(cameraStream);
  $("camera-shot").disabled = busy || capturing || !cameraStream || !$("camera-video").videoWidth;
}

async function openCamera() {
  if (busy || !catalog || cameraStream || openingCamera) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    $("camera-file").click();
    return;
  }
  const request = ++cameraRequest;
  openingCamera = true;
  $("camera-panel").hidden = false;
  updateCameraControls();
  status("photo-status","카메라를 여는 중…");
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio:false,video:{facingMode:{ideal:"environment"},width:{ideal:2400},height:{ideal:1600}}
    });
    if (request !== cameraRequest) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    cameraStream = stream;
    $("camera-video").srcObject = stream;
    await $("camera-video").play();
    if (request === cameraRequest) status("photo-status","촬영 후 인식이 끝나면 다음 물품을 이어서 찍을 수 있습니다.");
  } catch {
    if (request !== cameraRequest) return;
    closeCamera();
    status("photo-status","카메라를 열 수 없습니다. 기본 카메라로 찍거나 갤러리에서 선택하세요.","error");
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

function cropCameraGuide(frame, videoBox, guideBox) {
  const scale = Math.min(videoBox.width / frame.width,videoBox.height / frame.height);
  if (!scale) return null;
  // object-fit: contain centers the image within the video element.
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
  try {
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video,0,0);
    const guide = cropCameraGuide(canvas,video.getBoundingClientRect(),$("camera-guide").getBoundingClientRect());
    const photo = await new Promise(resolve => canvas.toBlob(resolve,"image/jpeg",0.92));
    if (!photo) throw new Error("촬영 실패");
    await scan([new File([photo],"라벨 " + new Date().toLocaleTimeString("ko-KR"),{type:"image/jpeg"})],guide);
  } catch {
    status("photo-status","사진을 저장하지 못했습니다. 다시 촬영하세요.","error");
  } finally {
    capturing = false;
    updateCameraControls();
  }
}

function buildCatalog(workbook) {
  for (const name of workbook.SheetNames) {
    const grid = XLSX.utils.sheet_to_json(workbook.Sheets[name], {header:1, defval:null, raw:true});
    const headerRow = grid.findIndex(row => [fields.id,fields.rfid,fields.g2b].every(field => row.includes(field)));
    if (headerRow === -1) continue;
    const headers = grid[headerRow];
    const col = Object.fromEntries(Object.entries(fields).map(([key,field]) => [key,headers.indexOf(field)]));
    const indexes = {id:new Map(),rfid:new Map(),g2b:new Map()};
    const data = [];
    for (const [offset, cells] of grid.slice(headerRow + 1).entries()) {
      const id = normalize(cells[col.id]), rfid = normalize(cells[col.rfid]), g2b = normalize(cells[col.g2b]);
      if (!id && !rfid && !g2b) continue;
      const record = {key:id || rfid || name + ":" + offset, headers, cells,
        name:cells[col.name] || cells[col.spec], spec:cells[col.spec],
        id:cells[col.id], rfid:cells[col.rfid], g2b:cells[col.g2b],
        location:cells[col.location], price:cells[col.price]};
      data.push(record);
      for (const [kind, value] of Object.entries({id,rfid,g2b})) {
        if (!value) continue;
        if (!indexes[kind].has(value)) indexes[kind].set(value, []);
        indexes[kind].get(value).push(record);
      }
    }
    if (data.length) return {indexes, count:data.length};
  }
  throw new Error("물품고유번호, RFID 관리번호, G2B목록번호 열이 있는 엑셀을 선택하세요.");
}

async function loadSource(file) {
  if (!file || busy) return;
  setBusy(true);
  status("source-status","원본 엑셀을 읽는 중…");
  try {
    if (!globalThis.XLSX) throw new Error("엑셀 처리 모듈을 불러오지 못했습니다. 인터넷 연결을 확인하고 새로고침하세요.");
    if (!/\.xlsx$/i.test(file.name)) throw new Error(".xlsx 형식의 파일을 선택하세요.");
    catalog = buildCatalog(XLSX.read(await file.arrayBuffer(), {cellDates:true}));
    $("results").replaceChildren();
    status("source-status",file.name + " · " + catalog.count.toLocaleString("ko-KR") + "건","success");
    status("photo-status","사진을 선택하면 라벨의 번호를 읽습니다.");
  } catch (error) {
    status("source-status",error.message + (catalog ? " 이전 원본을 계속 사용합니다." : ""),"error");
  } finally {
    setBusy(false);
  }
}

function identify(text, indexes) {
  const source = text.normalize("NFKC").toUpperCase();
  const dash = "[\\s.‐‑–—−-]*";
  const digits = (length) => "(?:[0-9OILZSB]" + dash + "){" + (length - 1) + "}[0-9OILZSB]";
  const numbers = value => normalize(value).replace(/[OILZSB]/g,char => ({O:"0",I:"1",L:"1",Z:"2",S:"5",B:"8"})[char]);
  const patterns = {
    id:new RegExp("\\bM" + dash + "(" + digits(9) + ")\\b","g"),
    rfid:new RegExp("\\bKKR" + dash + "GAM" + dash + "(" + digits(10) + ")\\b","g"),
    g2b:new RegExp("\\b(" + digits(8) + ")" + dash + "(" + digits(8) + ")\\b","g")
  };
  const found = {};
  for (const [kind,pattern] of Object.entries(patterns)) {
    const prefix = {id:"M",rfid:"KKRGAM",g2b:""}[kind];
    const keys = [...source.matchAll(pattern)].map(match => prefix + numbers(match.slice(1).join("")));
    found[kind] = [...new Set(keys.flatMap(key => indexes[kind].get(key) || []))];
  }
  const exact = [...new Set([...found.id,...found.rfid])];
  if (exact.length) {
    const agrees = !found.g2b.length || found.g2b.includes(exact[0]);
    return {records:exact, auto:exact.length === 1 && agrees};
  }
  return {records:found.g2b,auto:false};
}

function persist() {
  try {
    localStorage.setItem(storageKey,JSON.stringify([...rows.values()]));
  } catch {
    status("photo-status","브라우저 저장 공간이 부족하거나 제한되어 있습니다. 작업을 마치기 전에 엑셀을 다운로드하세요.","error");
  }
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
  $("export").disabled = rows.size === 0;
  const fragment = document.createDocumentFragment();
  for (const record of rows.values()) {
    const tr = document.createElement("tr");
    const amount = typeof record.price === "number" ? record.price.toLocaleString("ko-KR") + "원" : record.price;
    const entries = [["품명",record.name],["물품고유번호",record.id],["G2B 목록번호",record.g2b],
      ["설치장소",record.location],["취득금액",amount]];
    for (const [label,value] of entries) {
      const cell = tr.insertCell();
      cell.dataset.label = label;
      cell.textContent = value ?? "—";
    }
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

function showResult(label, message, records = []) {
  const section = document.createElement("div");
  section.className = "candidate";
  const caption = document.createElement("p");
  caption.textContent = label + " · " + message;
  section.append(caption);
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
    button.addEventListener("click",() => { add(record); update(); });
    option.append(info,button);
    section.append(option);
  }
  $("results").prepend(section);
}

$("lookup").addEventListener("submit",event => {
  event.preventDefault();
  const query = normalize($("query").value);
  const {indexes} = catalog;
  const matches = indexes.id.get(query) || indexes.rfid.get(query) || indexes.g2b.get(query) || [];
  showResult("직접 검색", matches.length ? matches.length + "건 · 추가할 물품을 선택하세요." : "일치하는 물품이 없습니다.", matches);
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
      return Tesseract.createWorker("eng",1,{workerPath:base + "worker.min.js",
        corePath:"https://cdn.jsdelivr.net/npm/tesseract.js-core@6.0.0",
        langPath:"https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int"});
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

async function readPhoto(file, worker, indexes, guide) {
  const candidates = new Set();
  const recognize = async input => {
    const {data} = await worker.recognize(input);
    const attempt = identify(data.text,indexes);
    for (const record of attempt.records) candidates.add(record);
    return attempt.auto ? attempt : null;
  };
  const readDetectedLabels = async source => {
    let labels;
    try {
      labels = typeof labelRegion === "undefined" ? [] : labelRegion.detect(source);
    } catch {
      // A failed optional crop should still allow full-image OCR.
      return null;
    }
    if (!labels.length) return null;
    await worker.setParameters({tessedit_pageseg_mode:"11"});
    for (const label of labels) {
      const upright = await recognize(label);
      if (upright) return {...upright,rectified:true};
      const rotated = document.createElement("canvas");
      rotated.width = label.width;
      rotated.height = label.height;
      const context = rotated.getContext("2d");
      context.translate(rotated.width,rotated.height);
      context.rotate(Math.PI);
      context.drawImage(label,0,0);
      const flipped = await recognize(rotated);
      if (flipped) return {...flipped,rectified:true};
    }
    return null;
  };
  if (guide) {
    const detected = await readDetectedLabels(guide);
    if (detected) return detected;
    await worker.setParameters({tessedit_pageseg_mode:"11"});
    const direct = await recognize(guide);
    if (direct) return direct;
  }
  const image = await decodePhoto(file);
  try {
    const detected = await readDetectedLabels(image);
    if (detected) return detected;
    const oriented = document.createElement("canvas");
    const crop = document.createElement("canvas");
    const context = oriented.getContext("2d");
    const cropContext = crop.getContext("2d");
    const angles = image.width < image.height ? [0,90,270,180] : [0,180,90,270];
    const passes = [
      {mode:"11",regions:[[0,0,1,1]],limit:2400,tilt:0,contrast:1.45},
      {mode:"11",regions:[[.06,.47,.88,.32],[.06,.2,.88,.42],[.06,.04,.88,.35]],limit:4200,tilt:0,contrast:1.25},
      {mode:"6",regions:[[0,.5,1,.5]],limit:3000,tilt:-3,contrast:1.65}
    ];
    for (const pass of passes) {
      await worker.setParameters({tessedit_pageseg_mode:pass.mode});
      const scale = Math.min(1.8,pass.limit / Math.max(image.width,image.height));
      const width = Math.max(1,Math.round(image.width * scale));
      const height = Math.max(1,Math.round(image.height * scale));
      for (const angle of angles) {
        const swapped = angle % 180 !== 0;
        oriented.width = swapped ? height : width;
        oriented.height = swapped ? width : height;
        context.fillStyle = "#fff";
        context.fillRect(0,0,oriented.width,oriented.height);
        context.translate(oriented.width / 2,oriented.height / 2);
        context.rotate((angle + pass.tilt) * Math.PI / 180);
        context.filter = "grayscale(1) contrast(" + pass.contrast + ")";
        context.drawImage(image,-width / 2,-height / 2,width,height);
        for (const [left,top,w,h] of pass.regions) {
          let input = oriented;
          if (w !== 1 || h !== 1) {
            const x = Math.floor(left * oriented.width);
            const y = Math.floor(top * oriented.height);
            crop.width = Math.max(1,Math.floor(w * oriented.width));
            crop.height = Math.max(1,Math.floor(h * oriented.height));
            cropContext.drawImage(oriented,x,y,crop.width,crop.height,0,0,crop.width,crop.height);
            input = crop;
          }
          const attempt = await recognize(input);
          if (attempt) return attempt;
        }
      }
    }
    return {records:[...candidates],auto:false};
  } finally {
    image.close?.();
  }
}

async function scan(files, guide = null) {
  if (!catalog || busy || !files.length) return;
  setBusy(true);
  let added = 0, duplicates = 0, review = 0;
  try {
    status("photo-status","문자 인식 모듈을 준비하는 중… 첫 실행은 시간이 걸릴 수 있습니다.");
    const worker = await getWorker();
    for (const [index,file] of files.entries()) {
      status("photo-status","사진 인식 중 · " + (index + 1) + " / " + files.length + " · " + file.name);
      if (photoUrl) URL.revokeObjectURL(photoUrl);
      photoUrl = URL.createObjectURL(file);
      $("preview").src = photoUrl;
      $("preview").hidden = false;
      try {
        const {records,auto,rectified} = await readPhoto(file,worker,catalog.indexes,index === 0 ? guide : null);
        if (auto) {
          const record = records[0];
          const isNew = add(record);
          if (isNew) added++; else duplicates++;
          showResult(file.name,(isNew ? "추가됨" : "이미 추가됨") + " · " + record.name + " · " + record.id
            + (rectified ? " · 라벨 자동 보정" : ""));
        } else {
          review++;
          showResult(file.name,records.length ? records.length + "건 발견 · 추가할 물품을 선택하세요."
            : "번호를 찾지 못했습니다. 라벨을 가까이에서 다시 찍거나 번호를 직접 검색하세요.",records);
        }
      } catch {
        review++;
        showResult(file.name,"사진을 읽지 못했습니다. JPG 또는 PNG로 다시 올리거나 번호를 직접 검색하세요.");
      }
    }
    status("photo-status","추가 " + added + "건 · 중복 " + duplicates + "건 · 확인 필요 " + review + "건",review ? "" : "success");
  } catch {
    status("photo-status","문자 인식 모듈을 불러오지 못했습니다. 인터넷 연결을 확인해 다시 시도하거나 번호를 직접 검색하세요.","error");
  } finally {
    setBusy(false);
  }
}

function exportWorkbook() {
  if (!rows.size) return;
  try {
    if (!globalThis.XLSX) throw new Error("엑셀 처리 모듈을 불러오지 못했습니다.");
    const records = [...rows.values()];
    const signature = headers => JSON.stringify(headers);
    const groups = new Map();
    for (const record of records) {
      const key = signature(record.headers);
      if (!groups.has(key)) groups.set(key,[record.headers]);
      groups.get(key).push(record.cells);
    }
    const workbook = XLSX.utils.book_new();
    for (const [i,grid] of [...groups.values()].entries()) {
      const sheet = XLSX.utils.aoa_to_sheet(grid,{cellDates:true,dateNF:"yyyy-mm-dd"});
      sheet["!cols"] = grid[0].map(header => ({wch:header === fields.spec ? 54 : 22}));
      sheet["!autofilter"] = {ref:sheet["!ref"]};
      XLSX.utils.book_append_sheet(workbook,sheet, i ? "불용처리 대상 " + (i + 1) : "불용처리 대상");
    }
    const date = new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Seoul"}).format(new Date());
    XLSX.writeFile(workbook,"불용처리_대상명단_" + date + ".xlsx",{compression:true});
  } catch (error) {
    status("photo-status",error.message,"error");
  }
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
filePicker("photos","photo-drop",scan);
$("camera-file").addEventListener("change",event => {
  const files = [...event.target.files];
  event.target.value = "";
  scan(files);
});
$("camera-open").addEventListener("click",openCamera);
$("camera-close").addEventListener("click",closeCamera);
$("camera-shot").addEventListener("click",captureLabel);
$("camera-video").addEventListener("loadedmetadata",updateCameraControls);
window.addEventListener("pagehide",closeCamera);
$("export").addEventListener("click",exportWorkbook);
renderRoster();
