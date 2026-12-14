"use strict";

const labelRegion = (() => {
  const cross = (a,b,c) => (b.x-a.x)*(c.y-a.y) - (b.y-a.y)*(c.x-a.x);
  const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y);
  const area = points => Math.abs(points.reduce((sum,p,i) => {
    const q = points[(i+1) % points.length];
    return sum + p.x*q.y - p.y*q.x;
  },0)) / 2;

  function hull(points) {
    points.sort((a,b) => a.x-b.x || a.y-b.y);
    const half = ordered => {
      const result = [];
      for (const point of ordered) {
        while (result.length > 1 && cross(result.at(-2),result.at(-1),point) <= 0) result.pop();
        result.push(point);
      }
      return result.slice(0,-1);
    };
    return [...half(points),...half(points.reverse())];
  }

  function corners(outline) {
    const points = [...outline];
    while (points.length > 4) {
      let smallest = Infinity, index = 0;
      for (let i = 0; i < points.length; i++) {
        const contribution = cross(points.at(i-1),points[i],points[(i+1) % points.length]);
        if (contribution < smallest) {
          smallest = contribution;
          index = i;
        }
      }
      points.splice(index,1);
    }
    if (points.length !== 4) return null;
    const across = distance(points[0],points[1]) + distance(points[2],points[3]);
    const down = distance(points[1],points[2]) + distance(points[3],points[0]);
    if (across < down) points.push(points.shift());
    return points;
  }

  function mergeShortGaps(mask,width,height) {
    // The thin black rules printed on a label can split its white background.
    for (const [lines,length,step,lineStep] of [[height,width,1,width],[width,height,width,1]]) {
      for (let line = 0; line < lines; line++) {
        const base = line * lineStep;
        let last = -9;
        for (let offset = 0; offset < length; offset++) {
          if (!mask[base + offset*step]) continue;
          if (offset-last <= 4) {
            for (let gap = last+1; gap < offset; gap++) mask[base + gap*step] = 1;
          }
          last = offset;
        }
      }
    }
  }

  function candidates(image,width,height) {
    const total = width*height;
    const queue = new Int32Array(total);
    const found = [];
    for (const threshold of [165,200,135]) {
      const mask = new Uint8Array(total);
      for (let i = 0; i < total; i++) {
        const offset = i*4;
        const r = image[offset], g = image[offset+1], b = image[offset+2];
        mask[i] = (.299*r + .587*g + .114*b >= threshold && Math.max(r,g,b)-Math.min(r,g,b) < 72) ? 1 : 0;
      }
      mergeShortGaps(mask,width,height);
      for (let start = 0; start < total; start++) {
        if (!mask[start]) continue;
        let end = 1, minX = width, maxX = -1, minY = height, maxY = -1, border = 0;
        queue[0] = start;
        mask[start] = 0;
        const visit = point => {
          if (!mask[point]) return;
          queue[end++] = point;
          mask[point] = 0;
        };
        for (let next = 0; next < end; next++) {
          const point = queue[next], y = Math.floor(point/width), x = point-y*width;
          minX = Math.min(minX,x);
          maxX = Math.max(maxX,x);
          minY = Math.min(minY,y);
          maxY = Math.max(maxY,y);
          if (x === 0 || x === width-1 || y === 0 || y === height-1) border++;
          if (x > 0) visit(point-1);
          if (x < width-1) visit(point+1);
          if (y > 0) visit(point-width);
          if (y < height-1) visit(point+width);
        }
        if (end < total*.012 || border > (width+height)*.18) continue;
        const boundsWidth = maxX-minX+1, boundsHeight = maxY-minY+1;
        if (boundsWidth < 18 || boundsHeight < 12 || end < boundsWidth*boundsHeight*.24) continue;
        const rowLeft = new Int32Array(boundsHeight).fill(width);
        const rowRight = new Int32Array(boundsHeight).fill(-1);
        for (let i = 0; i < end; i++) {
          const point = queue[i], y = Math.floor(point/width), x = point-y*width;
          rowLeft[y-minY] = Math.min(rowLeft[y-minY],x);
          rowRight[y-minY] = Math.max(rowRight[y-minY],x);
        }
        const boundary = [];
        for (let y = minY; y <= maxY; y++) {
          if (rowRight[y-minY] >= 0) boundary.push({x:rowLeft[y-minY],y},{x:rowRight[y-minY],y});
        }
        const outline = hull(boundary);
        const quad = corners(outline);
        if (!quad) continue;
        const polygonArea = area(quad);
        const ratio = (distance(quad[0],quad[1])+distance(quad[2],quad[3])) /
          (distance(quad[1],quad[2])+distance(quad[3],quad[0]));
        const fit = polygonArea/area(outline);
        if (fit < .78 || ratio < 1.25 || ratio > 12 || end < polygonArea*.46) continue;
        const score = polygonArea/total * fit * Math.min(1,end/polygonArea) / (1+Math.abs(Math.log(ratio/3)));
        const center = {x:(minX+maxX)/2,y:(minY+maxY)/2};
        const duplicate = found.findIndex(item => distance(item.center,center) < 14 &&
          Math.abs(item.polygonArea-polygonArea) < polygonArea*.25);
        const item = {quad,score,center,polygonArea};
        if (duplicate < 0) found.push(item);
        else if (score > found[duplicate].score) found[duplicate] = item;
      }
    }
    return found.sort((a,b) => b.score-a.score).slice(0,2).map(item => item.quad);
  }

  function rectify(source,points) {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d",{willReadFrequently:true});
    const left = Math.floor(Math.min(...points.map(p => p.x)));
    const top = Math.floor(Math.min(...points.map(p => p.y)));
    const width = Math.ceil(Math.max(...points.map(p => p.x)))-left+1;
    const height = Math.ceil(Math.max(...points.map(p => p.y)))-top+1;
    const scale = Math.min(1,2300/Math.max(width,height));
    canvas.width = Math.ceil(width*scale);
    canvas.height = Math.ceil(height*scale);
    context.drawImage(source,left,top,width,height,0,0,width*scale,height*scale);
    const src = context.getImageData(0,0,canvas.width,canvas.height);
    const [a,b,c,d] = points.map(p => ({x:(p.x-left)*scale,y:(p.y-top)*scale}));
    const dx1=b.x-c.x, dx2=d.x-c.x, dx3=a.x-b.x+c.x-d.x;
    const dy1=b.y-c.y, dy2=d.y-c.y, dy3=a.y-b.y+c.y-d.y;
    const determinant=dx1*dy2-dx2*dy1;
    if (Math.abs(determinant) < 1e-6) return null;
    // Project normalized rectangle coordinates back into the photographed quad.
    const g=(dx3*dy2-dx2*dy3)/determinant, h=(dx1*dy3-dx3*dy1)/determinant;
    const ax=b.x-a.x+g*b.x, bx=d.x-a.x+h*d.x;
    const ay=b.y-a.y+g*b.y, by=d.y-a.y+h*d.y;
    const outWidth = Math.max(2,Math.round((distance(a,b)+distance(c,d))/2));
    const outHeight = Math.max(2,Math.round((distance(b,c)+distance(d,a))/2));
    const output = document.createElement("canvas");
    output.width = outWidth;
    output.height = outHeight;
    const target = output.getContext("2d");
    const pixels = target.createImageData(outWidth,outHeight);
    for (let y = 0, offset = 0; y < outHeight; y++) {
      const v = y/(outHeight-1);
      for (let x = 0; x < outWidth; x++, offset+=4) {
        const u = x/(outWidth-1), denominator = 1+g*u+h*v;
        const sx = Math.max(0,Math.min(src.width-1,(ax*u+bx*v+a.x)/denominator));
        const sy = Math.max(0,Math.min(src.height-1,(ay*u+by*v+a.y)/denominator));
        const x0 = Math.floor(sx), y0 = Math.floor(sy);
        const x1 = Math.min(src.width-1,x0+1), y1 = Math.min(src.height-1,y0+1);
        const wx = sx-x0, wy = sy-y0;
        for (let channel = 0; channel < 3; channel++) {
          const upper = src.data[(y0*src.width+x0)*4+channel]*(1-wx) + src.data[(y0*src.width+x1)*4+channel]*wx;
          const lower = src.data[(y1*src.width+x0)*4+channel]*(1-wx) + src.data[(y1*src.width+x1)*4+channel]*wx;
          pixels.data[offset+channel] = upper*(1-wy) + lower*wy;
        }
        pixels.data[offset+3] = 255;
      }
    }
    target.putImageData(pixels,0,0);
    return output;
  }

  function detect(source) {
    const preview = document.createElement("canvas");
    const scale = Math.min(1,520/Math.max(source.width,source.height));
    preview.width = Math.max(1,Math.round(source.width*scale));
    preview.height = Math.max(1,Math.round(source.height*scale));
    const ctx = preview.getContext("2d",{willReadFrequently:true});
    ctx.drawImage(source,0,0,preview.width,preview.height);
    const {data} = ctx.getImageData(0,0,preview.width,preview.height);
    return candidates(data,preview.width,preview.height).map(quad =>
      rectify(source,quad.map(p => ({x:p.x*source.width/preview.width,y:p.y*source.height/preview.height})))
    ).filter(Boolean);
  }

  return {detect};
})();
