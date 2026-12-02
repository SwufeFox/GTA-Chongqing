import * as THREE from '../../vendor/three.module.js';

const LINE_1 = 0xb82432;
const LINE_2 = 0x519c37;
const SILVER = 0xc5cdd0;
const TRIM = 0x34414a;
const RUBBER = 0x222830;
const GLASS_FRAME = 0x17252b;
const WHITE_LIGHT = 0xffeed2;
const RED_LIGHT = 0xf1433a;
const PLATFORM_HEIGHT = 1.1;
const PLATFORM_LENGTH = 68;
const FONT = '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif';

// Vertex colors keep each part of the kit in a single lit or unlit draw call.
class RailBatch {
  positions = [];
  normals = [];
  colors = [];
  indices = [];
  color = new THREE.Color();
  shade = new THREE.Color();
  normal = new THREE.Vector3();
  edge = new THREE.Vector3();

  constructor(unitBox) {
    this.unitBox = unitBox;
  }

  primitive(shape, color, x, y, z, w, h, d) {
    const base = this.positions.length / 3;
    const positions = shape.attributes.position.array;
    const normals = shape.attributes.normal.array;
    this.color.set(color);
    const { r, g, b } = this.color;
    for (let i = 0; i < positions.length; i += 3) {
      this.positions.push(x + positions[i] * w, y + positions[i + 1] * h, z + positions[i + 2] * d);
      this.normals.push(normals[i], normals[i + 1], normals[i + 2]);
      this.colors.push(r, g, b);
    }
    for (const index of shape.index.array) this.indices.push(base + index);
  }

  box(color, x, y, z, w, h, d) {
    this.primitive(this.unitBox, color, x, y, z, w, h, d);
  }

  face(points, bottomColor, topColor = bottomColor) {
    const [a, b, c] = points;
    this.normal.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    this.edge.set(c[0] - a[0], c[1] - a[1], c[2] - a[2]);
    this.normal.cross(this.edge).normalize();
    this.color.set(bottomColor);
    this.shade.set(topColor);
    const base = this.positions.length / 3;
    let low = Infinity, high = -Infinity;
    if (topColor !== bottomColor) {
      for (const [, y] of points) {
        low = Math.min(low, y);
        high = Math.max(high, y);
      }
    }
    const { r, g, b: blue } = this.color;
    const { r: sr, g: sg, b: sb } = this.shade;
    for (const [x, y, z] of points) {
      const t = low < high ? (y - low) / (high - low) : 0;
      this.positions.push(x, y, z);
      this.normals.push(this.normal.x, this.normal.y, this.normal.z);
      this.colors.push(r + (sr - r) * t, g + (sg - g) * t, blue + (sb - blue) * t);
    }
    for (let i = 2; i < points.length; i++) this.indices.push(base, base + i - 1, base + i);
  }

  geometry() {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    geometry.setIndex(this.indices);
    return geometry;
  }
}

function clippedRect(left, bottom, right, top, bevel) {
  return [
    [left + bevel, bottom], [right - bevel, bottom], [right, bottom + bevel], [right, top - bevel],
    [right - bevel, top], [left + bevel, top], [left, top - bevel], [left, bottom + bevel],
  ];
}

function addCar(shell, glass, mono, color, role, half, axle, roller) {
  const cab = role !== 'middle';
  const width = mono ? 1.42 : 1.47;
  const rake = mono ? 0.26 : 0.13;
  const frontZ = (y) => half - (y - 1.75) * rake;
  const profile = [
    [-1.15, 1.09], [1.15, 1.09], [width - 0.06, 1.30], [width, 1.43],
    [width, 3.37], [width - 0.10, 3.65], [width - 0.24, 3.86], [width - 0.47, 3.97],
    [0.47 - width, 3.97], [0.24 - width, 3.86], [0.10 - width, 3.65], [-width, 3.37],
    [-width, 1.43], [0.06 - width, 1.30],
  ];
  const rear = profile.map(([x, y]) => [x * 0.93, y, -half]);
  const shoulder = profile.map(([x, y]) => [x, y, -half + 0.28]);
  const cabStart = half - (mono ? 1.4 : 1.15);
  const forward = profile.map(([x, y]) => [x, y, cab ? cabStart : half - 0.28]);
  const noseWidth = mono ? 0.87 : 0.92;
  const end = profile.map(([x, y]) => [x * (cab ? noseWidth : 0.93), y, cab ? frontZ(y) : half]);
  const rings = [rear, shoulder, forward, end];
  for (let i = 0; i < profile.length; i++) {
    const next = (i + 1) % profile.length;
    const paint = i < 3 || i > 11 ? TRIM : i >= 5 && i <= 9 ? 0xa6b1b7 : SILVER;
    for (let j = 1; j < rings.length; j++) {
      const a = rings[j - 1], b = rings[j];
      shell.face([a[i], a[next], b[next], b[i]], paint);
    }
  }
  shell.face(rear.slice().reverse(), SILVER);
  shell.face(end, cab ? color : SILVER);

  const sidePanel = (batch, side, offset, outline, dark, light) => {
    const points = outline.map(([z, y]) => {
      const taper = cab ? THREE.MathUtils.clamp((z - cabStart) / (frontZ(y) - cabStart), 0, 1) : 0;
      return [side * (width * (1 - taper * (1 - noseWidth)) + offset), y, z];
    });
    if (side > 0) points.reverse();
    batch.face(points, dark, light);
  };
  const doors = mono ? [-4.52, 0, 4.52] : [-5.95, -2.0, 2.0, 5.95];
  const doorHalf = mono ? 0.72 : 0.66;
  for (const side of [-1, 1]) {
    const bodyStart = -half + 0.28;
    const bodyEnd = cab ? cabStart : half - 0.28;
    const stripe = (bottom, top, paint) => {
      sidePanel(shell, side, 0.007, [[bodyStart, bottom], [bodyEnd, bottom], [bodyEnd, top], [bodyStart, top]], paint);
      if (cab) {
        sidePanel(shell, side, 0.007, [[bodyEnd, bottom], [frontZ(bottom) - 0.025, bottom],
          [frontZ(top) - 0.025, top], [bodyEnd, top]], paint);
      }
    };
    stripe(1.70, 1.94, color);
    stripe(1.58, 1.63, mono ? 0x397a30 : color);
    sidePanel(shell, side, 0.007, clippedRect(bodyStart, 2.24, bodyEnd, 3.27, 0.06), 0x46535b);
    shell.box(0x9caab1, side * width, 3.34, (bodyStart + bodyEnd) / 2, 0.025, 0.046, bodyEnd - bodyStart);

    const addWindow = (lo, hi, bottom, top, lift = 0) => {
      sidePanel(glass, side, 0.017 + lift, clippedRect(lo, bottom, hi, top, 0.15), GLASS_FRAME);
      sidePanel(glass, side, 0.021 + lift, clippedRect(lo + 0.055, bottom + 0.05, hi - 0.055, top - 0.05, 0.11), 0x14242e, 0x5b7179);
      sidePanel(glass, side, 0.024 + lift, [[lo + 0.17, top - 0.13], [hi - 0.15, top - 0.24],
        [hi - 0.18, top - 0.17], [lo + 0.23, top - 0.09]], 0x708992);
    };
    let cursor = bodyStart + 0.06;
    const windowEnd = bodyEnd - (cab ? 0.10 : 0.06);
    for (const door of [...doors, windowEnd + doorHalf + 0.09]) {
      const end = Math.min(windowEnd, door - doorHalf - 0.09);
      const span = end - cursor;
      if (span > 2.18) {
        const mullion = (cursor + end) / 2;
        addWindow(cursor, mullion - 0.045, 2.30, 3.20);
        addWindow(mullion + 0.045, end, 2.30, 3.20);
      } else if (span > 0.50) {
        addWindow(cursor, end, 2.30, 3.20);
      }
      cursor = door + doorHalf + 0.09;
    }
    for (const z of doors) {
      sidePanel(shell, side, 0.018, clippedRect(z - doorHalf, 1.45, z + doorHalf, 3.31, 0.055), TRIM);
      shell.box(0xaebac0, side * (width - 0.01), 1.24, z, 0.15, 0.075, doorHalf * 2 + 0.10);
      for (const hand of [-1, 1]) {
        const middle = z + hand * doorHalf / 2;
        const leafHalf = doorHalf / 2 - 0.017;
        sidePanel(shell, side, 0.025, clippedRect(middle - leafHalf, 1.47, middle + leafHalf, 3.28, 0.038), SILVER);
        sidePanel(shell, side, 0.030, clippedRect(middle - leafHalf, 1.70, middle + leafHalf, 1.94, 0.01), color);
        addWindow(middle - leafHalf + 0.067, middle + leafHalf - 0.067, 2.34, 3.17, 0.014);
      }
      shell.box(TRIM, side * (width + 0.031), 2.05, z + doorHalf + 0.09, 0.035, 0.12, 0.11);
      glass.box(0xeabe66, side * (width + 0.053), 2.07, z + doorHalf + 0.09, 0.012, 0.035, 0.045);
    }
    if (cab) {
      sidePanel(shell, side, 0.013, clippedRect(cabStart, 2.13, frontZ(3.28) - 0.06, 3.29, 0.13), GLASS_FRAME);
      addWindow(cabStart + 0.07, frontZ(3.23) - 0.13, 2.29, 3.22);
    }
  }

  for (const zz of [-1, 1]) {
    if (zz > 0 && cab) continue;
    shell.box(RUBBER, 0, 2.27, zz * (half + 0.10), 1.56, 2.22, 0.28);
    for (let i = 0; i < 3; i++) {
      shell.box(TRIM, 0, 2.27, zz * (half + 0.14 + i * 0.09), 1.64, 2.27, 0.042);
    }
    shell.box(RUBBER, 0, 0.97, zz * (half + 0.15), 0.44, 0.31, 0.29);
  }
  if (cab) {
    const fascia = (batch, offset, shape, dark, light) => batch.face(shape.map(([x, y]) => [x, y, frontZ(y) + offset]), dark, light);
    fascia(glass, 0.016, [[-1.17, 2.17], [1.17, 2.17], [1.22, 2.40], [1.17, 3.33],
      [0.96, 3.57], [-0.96, 3.57], [-1.17, 3.33], [-1.22, 2.40]], GLASS_FRAME);
    fascia(glass, 0.026, [[-1.06, 2.47], [1.06, 2.47], [1.06, 3.28], [0.91, 3.44], [-0.91, 3.44], [-1.06, 3.28]], 0x172632, 0x657c85);
    fascia(glass, 0.031, [[-0.95, 3.29], [0.98, 3.06], [0.98, 3.19], [-0.87, 3.376]], 0x778d95);
    fascia(glass, 0.039, [[-0.64, 2.55], [0.47, 2.81], [0.50, 2.84], [-0.59, 2.60]], 0x172228);
    fascia(glass, 0.031, clippedRect(-0.40, 3.33, 0.40, 3.49, 0.023), 0x1d2d33);
    fascia(glass, 0.037, clippedRect(-0.27, 3.385, 0.27, 3.445, 0.012), mono ? 0x9cde68 : 0xf5b462);
    fascia(shell, 0.018, clippedRect(-1.13, 1.25, 1.13, 1.43, 0.065), TRIM);
    for (const side of [-1, 1]) {
      const x = side * 0.85;
      fascia(glass, 0.02, clippedRect(x - 0.28, 1.60, x + 0.28, 1.91, 0.10), GLASS_FRAME);
      fascia(glass, 0.03, clippedRect(x - 0.21, 1.67, x + 0.21, 1.83, 0.06), role === 'rear' ? RED_LIGHT : WHITE_LIGHT);
    }
    shell.box(RUBBER, 0, 0.98, half + 0.03, 0.61, 0.28, 0.37);
  }

  for (const z of [-half * 0.63, half * 0.63]) {
    shell.box(TRIM, 0, 0.87, z, 2.17, 0.34, 2.55);
    for (const stagger of [-0.70, 0.70]) {
      for (const side of [-1, 1]) {
        const x = side * (mono ? 0.40 : 0.73);
        shell.primitive(axle, mono ? RUBBER : 0x9aa4ab, x, 0.43, z + stagger, mono ? 0.34 : 0.18, 0.86, 0.86);
        if (mono) {
          shell.box(TRIM, side * 0.89, -0.04, z + stagger, 0.46, 0.56, 0.40);
          shell.primitive(roller, RUBBER, side * 0.68, -0.25, z + stagger, 0.47, 0.20, 0.47);
        } else {
          shell.primitive(axle, TRIM, x + side * 0.11, 0.43, z + stagger, 0.08, 0.61, 0.61);
        }
      }
    }
    shell.box(SILVER, 0, 4.015, z * 0.72, mono ? 1.46 : 1.69, 0.19, 2.35);
    for (let i = -3; i <= 3; i++) shell.box(TRIM, 0, 4.12, z * 0.72 + i * 0.25, 1.15, 0.028, 0.065);
  }
  shell.box(0x66757d, 0, 0.87, 0, 1.73, 0.39, 3.19);
}

const PLATFORM_SIGNS = [
  [7.86, 3.06, -18, 4.80, 1.20, -Math.PI / 2],
  [7.86, 3.06, 18, 4.80, 1.20, -Math.PI / 2],
  [4.62, 3.89, -9, 3.64, 0.91, 0],
  [4.62, 3.89, 9, 3.64, 0.91, Math.PI],
];
const OPPOSITE_SIGN = [-3.67, 2.81, 0, 4.8, 1.20, Math.PI / 2];
const ENTRANCE_SIGNS = [[0, 2.50, -2.22, 3.84, 0.96, Math.PI]];

function addStation(structure, light, color, underground) {
  const length = PLATFORM_LENGTH;
  const y = PLATFORM_HEIGHT;
  const back = underground ? 0xc6c4b5 : 0xb8c2c2;
  const apron = underground ? 0xa8a79b : 0xa7b0b3;
  structure.box(0x687077, 4.89, y - 0.28, 0, 6.22, 0.53, length);
  structure.box(apron, 4.89, y - 0.045, 0, 6.22, 0.09, length);
  structure.box(0xe2c978, 1.88, y + 0.007, 0, 0.18, 0.024, length);
  structure.box(0xc59b30, 2.17, y + 0.009, 0, 0.34, 0.028, length);
  for (let i = -72; i <= 72; i++) {
    for (const x of [2.08, 2.25]) structure.box(0xf4cf55, x, y + 0.024, i * 0.46, 0.089, 0.012, 0.13);
  }
  for (let z = -31.5; z <= 31.5; z += 4.5) {
    structure.box(0x828b8e, 5.23, y + 0.002, z, 5.69, 0.008, 0.023);
  }
  for (const x of [3.0, 4.48, 5.96, 7.44]) structure.box(0x8f989a, x, y + 0.002, 0, 0.023, 0.008, length);

  const roofY = underground ? 5.27 : 5.19;
  structure.box(underground ? 0x858c90 : 0xafbec1, underground ? 2.10 : 5.16, roofY, 0,
    underground ? 12.2 : 5.88, 0.28, length);
  structure.box(TRIM, 2.23, roofY - 0.11, 0, 0.22, 0.37, length);
  structure.box(color, 2.12, roofY - 0.006, 0, 0.04, 0.10, length);
  if (underground) {
    structure.box(back, 8.08, 3.11, 0, 0.25, 4.06, length);
    structure.box(0x596669, 7.94, 1.42, 0, 0.08, 0.64, length);
    structure.box(color, 7.93, 3.71, 0, 0.08, 0.18, length);
    structure.box(0xa6aba7, -3.88, 2.42, 0, 0.32, 5.15, length);
    structure.box(0x424f52, -3.70, 0.49, 0, 0.10, 1.70, length);
    structure.box(color, -3.70, 3.59, 0, 0.09, 0.16, length);
    structure.box(0x343d40, -2.55, -0.25, 0, 2.65, 0.21, length);
    for (let z = -30; z <= 30; z += 3) {
      structure.box(0xa5a8a1, 7.946, 3.16, z, 0.022, 3.60, 0.024);
      structure.box(0x8f9794, -3.71, 2.45, z, 0.026, 4.94, 0.026);
    }
  } else {
    structure.box(0x59696d, 7.91, 1.76, 0, 0.08, 0.11, length);
    structure.box(0xa9b9bb, 7.91, 2.19, 0, 0.11, 0.095, length);
    structure.box(0x697a80, 7.94, 1.46, 0, 0.10, 0.52, length);
    for (let z = -33; z <= 33; z += 2.75) {
      structure.box(TRIM, 7.92, 1.79, z, 0.10, 0.82, 0.054);
    }
    for (const z of [-33.87, 33.87]) {
      structure.box(TRIM, 4.89, 1.68, z, 6.19, 0.14, 0.13);
      structure.box(0x899a9c, 4.89, 2.19, z, 6.19, 0.12, 0.12);
      for (const x of [1.82, 3.34, 4.89, 6.44, 7.95]) structure.box(TRIM, x, 1.65, z, 0.09, 1.10, 0.09);
    }
  }
  for (const z of [-30, -20, -10, 0, 10, 20, 30]) {
    structure.box(back, 7.54, 3.13, z, 0.40, 4.05, 0.46);
    structure.box(TRIM, 7.54, 1.23, z, 0.48, 0.27, 0.53);
    structure.box(0x687c82, 5.11, roofY - 0.24, z, 5.68, 0.23, 0.22);
    for (const x of [3.02, 6.88]) {
      light.box(0xe0eddf, x, roofY - 0.17, z, 0.13, 0.08, underground ? 8.8 : 5.8);
    }
    if (underground) light.box(0xc5deec, -3.67, 4.66, z, 0.04, 0.098, 4.9);
  }
  for (const z of [-25.4, 24.8]) {
    structure.box(TRIM, 7.38, 1.34, z, 0.54, 0.44, 2.72);
    structure.box(0x93a3a7, 7.26, 1.57, z, 0.70, 0.095, 2.88);
    structure.box(0x93a3a7, 7.57, 1.79, z, 0.092, 0.39, 2.88);
  }
  if (!underground) {
    structure.box(0x738d95, 6.95, 2.83, -13.1, 1.94, 3.45, 2.55);
    structure.box(SILVER, 5.95, 2.54, -13.1, 0.11, 2.88, 1.94);
    structure.box(GLASS_FRAME, 5.88, 2.45, -13.1, 0.07, 2.65, 1.59);
    for (const z of [-13.48, -12.72]) structure.box(0x899da4, 5.84, 2.45, z, 0.05, 2.59, 0.73);
    light.box(0x8dd69c, 5.77, 3.91, -13.1, 0.05, 0.10, 0.31);
  }
  for (const [x, yy, z, w, h, angle] of underground ? [...PLATFORM_SIGNS, OPPOSITE_SIGN] : PLATFORM_SIGNS) {
    const hanging = Math.abs(angle) !== Math.PI / 2;
    const backX = x - Math.sin(angle) * 0.082;
    const backZ = z - Math.cos(angle) * 0.082;
    structure.box(TRIM, backX, yy, backZ,
      hanging ? w + 0.08 : 0.13, h + 0.06, hanging ? 0.14 : w + 0.08);
    if (hanging) {
      for (const dx of [-1.22, 1.22]) {
        structure.box(TRIM, backX + dx, (roofY + yy + h / 2) / 2, backZ, 0.05, roofY - yy - h / 2, 0.05);
      }
    }
  }
}

function addEntrance(structure, light, color, underground) {
  structure.box(0x676e72, 0, 0.075, 0, 3.96, 0.15, 4.89);
  structure.box(0xbac0bb, 0, 0.16, -1.84, 3.76, 0.09, 1.16);
  structure.box(0x496069, 0, 1.40, 2.27, 3.76, 2.58, 0.28);
  structure.box(0x14303a, 0, 1.33, 2.10, 2.79, 2.34, 0.11);
  structure.box(0xa7b7b6, 0, 3.02, 0, 3.98, 0.22, 4.88);
  structure.box(TRIM, 0, 2.82, 0, 3.84, 0.18, 4.50);
  structure.box(color, 0, 2.98, -2.42, 3.98, 0.12, 0.075);
  structure.box(0x172b37, 0, 2.50, -2.14, 3.91, 1.01, 0.14);
  for (const side of [-1, 1]) {
    const x = side * 1.85;
    structure.box(0x748b91, x, 0.59, 0.13, 0.23, 0.91, 4.20);
    for (const z of [-1.96, 0.12, 2.12]) structure.box(TRIM, x, 1.60, z, 0.15, 2.51, 0.15);
    structure.box(0x597a85, x, 1.91, 0.10, 0.068, 1.79, 3.84);
    structure.box(0xadc0c3, side * 1.64, 1.20, -0.12, 0.08, 0.08, 3.34);
    light.box(0xebf4e9, side * 1.27, 2.69, 0.77, 0.12, 0.08, 2.57);
  }
  if (underground) {
    structure.box(0x838d8d, 0, 0.137, -1.56, 3.20, 0.274, 0.54);
    for (let i = 0; i < 5; i++) {
      const top = 0.42 - i * 0.061;
      structure.box(0x838d8d, 0, top / 2, -1.02 + i * 0.54, 3.20, top, 0.54);
      structure.box(0xb7ae80, 0, top + 0.002, -1.28 + i * 0.54, 3.15, 0.011, 0.075);
    }
  } else {
    structure.box(0x9ea8a6, 0, 0.11, 0.40, 3.35, 0.22, 3.31);
    for (const x of [-0.63, 0.63]) structure.box(0x8ba0a7, x, 1.35, 1.99, 1.22, 2.25, 0.13);
    light.box(0x92daab, 0, 2.56, 1.96, 0.37, 0.10, 0.08);
  }
}

function signGeometry(panels) {
  const positions = [], uv = [], indices = [];
  for (const [x, y, z, w, h, angle] of panels) {
    const base = positions.length / 3;
    const dx = Math.cos(angle) * w / 2, dz = -Math.sin(angle) * w / 2;
    positions.push(x - dx, y - h / 2, z - dz, x + dx, y - h / 2, z + dz,
      x + dx, y + h / 2, z + dz, x - dx, y + h / 2, z - dz);
    uv.push(0, 0, 1, 0, 1, 1, 0, 1);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geometry.setIndex(indices);
  return geometry;
}

function signMaterial(name, lineName, color, entrance) {
  const canvas = globalThis.document?.createElement?.('canvas');
  const ctx = canvas?.getContext?.('2d');
  if (!ctx?.fillRect || !ctx.fillText) return new THREE.MeshBasicMaterial({ color: 0x172b37 });
  canvas.width = 512;
  canvas.height = 128;
  ctx.fillStyle = '#172b37';
  ctx.fillRect(0, 0, 512, 128);
  ctx.fillStyle = `#${color.toString(16).padStart(6, '0')}`;
  ctx.fillRect(0, 0, 512, 12);
  ctx.fillRect(390, 63, 104, 42);
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f4f6f4';
  if (entrance) {
    ctx.font = `500 18px ${FONT}`;
    ctx.fillText('重庆轨道交通', 22, 34, 300);
  }
  ctx.font = `700 ${entrance ? 55 : 64}px ${FONT}`;
  ctx.fillText(name, 21, entrance ? 83 : 72, 348);
  ctx.textAlign = 'center';
  ctx.font = `700 24px ${FONT}`;
  ctx.fillText(lineName, 442, 86, 87);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;
  return new THREE.MeshBasicMaterial({ map, toneMapped: false });
}

export function createRailArt() {
  const box = new THREE.BoxGeometry(1, 1, 1);
  const roller = new THREE.CylinderGeometry(0.5, 0.5, 1, 10);
  const axle = roller.clone().rotateZ(Math.PI / 2);
  const metal = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.57, metalness: 0.13, emissive: 0x101519 });
  const stationMetal = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.76, emissive: 0x202428 });
  const unlit = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
  const outdoorSigns = signGeometry(PLATFORM_SIGNS);
  const undergroundSigns = signGeometry([...PLATFORM_SIGNS, OPPOSITE_SIGN]);
  const entranceSign = signGeometry(ENTRANCE_SIGNS);
  const geometry = new Set([box, roller, axle, outdoorSigns, undergroundSigns, entranceSign]);
  const trainKits = new Map(), stationKits = new Map(), entranceKits = new Map(), signs = new Map();
  const tint = (color, fallback) => new THREE.Color(color ?? fallback).getHex();

  function bake(build, material) {
    const structure = new RailBatch(box), light = new RailBatch(box);
    build(structure, light);
    const pieces = [[structure.geometry(), material], [light.geometry(), unlit]];
    for (const [geo] of pieces) geometry.add(geo);
    return pieces;
  }

  function addPieces(group, pieces, yaw = 0) {
    for (const [geo, material] of pieces) {
      const mesh = new THREE.Mesh(geo, material);
      mesh.rotation.y = yaw;
      group.add(mesh);
    }
  }

  function makeTrain(kind, color) {
    const mono = kind === 'monorail';
    const paint = tint(color, mono ? LINE_2 : LINE_1);
    const spacing = mono ? 15.7 : 17.12;
    const key = `${mono}:${paint}`;
    let kit = trainKits.get(key);
    if (!kit) {
      kit = ['front', 'middle', 'rear'].map(role => bake((shell, glass) => {
        addCar(shell, glass, mono, paint, role, spacing / 2 - 0.31, axle, roller);
      }, metal));
      trainKits.set(key, kit);
    }
    const group = new THREE.Group();
    group.name = mono ? '重庆轨道交通 2号线列车' : '重庆轨道交通 1号线列车';
    const cars = [0, 1, 1, 2].map((piece, i) => {
      const car = new THREE.Group();
      addPieces(car, kit[piece], piece === 2 ? Math.PI : 0);
      car.position.z = -i * spacing;
      group.add(car);
      return car;
    });
    return { group, cars, spacing };
  }

  function makeFacility({ name, lineName, color, underground }, entrance) {
    const paint = tint(color, underground ? LINE_1 : LINE_2);
    const key = `${!!underground}:${paint}`;
    const kits = entrance ? entranceKits : stationKits;
    let kit = kits.get(key);
    if (!kit) {
      const build = entrance ? addEntrance : addStation;
      kit = bake((shell, light) => build(shell, light, paint, underground), stationMetal);
      kits.set(key, kit);
    }
    const signKey = JSON.stringify([name, lineName, paint, entrance]);
    let sign = signs.get(signKey);
    if (!sign) {
      sign = signMaterial(name, lineName, paint, entrance);
      signs.set(signKey, sign);
    }
    const group = new THREE.Group();
    group.name = name;
    addPieces(group, kit);
    group.add(new THREE.Mesh(entrance ? entranceSign : underground ? undergroundSigns : outdoorSigns, sign));
    return group;
  }

  function dispose() {
    for (const geo of geometry) geo.dispose();
    for (const material of signs.values()) {
      material.map?.dispose();
      material.dispose();
    }
    for (const material of [metal, stationMetal, unlit]) material.dispose();
    geometry.clear();
    trainKits.clear();
    stationKits.clear();
    entranceKits.clear();
    signs.clear();
  }

  return {
    makeTrain,
    makeStation: options => makeFacility(options, false),
    makeEntrance: options => makeFacility(options, true),
    dispose,
  };
}
