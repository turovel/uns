const makeElement = (tag, className) => Object.assign(document.createElement(tag), { className });
const clampZoom = (value) => Math.min(20, Math.max(3, value));

export function createSchematicMap(container, { center: initialCenter, onClick, onMove, onZoom }) {
  const scene = makeElement('div', 'schematic-scene');
  const zone = makeElement('div', 'schematic-zone');
  const draft = makeElement('div', 'schematic-zone is-draft');
  const markers = makeElement('div', 'schematic-markers');
  const caption = makeElement('div', 'schematic-caption');
  caption.textContent = 'Схема координат';
  scene.append(zone, draft, markers, caption);
  container.append(scene);

  let center = initialCenter;
  let zoom = 15;
  let bounds;
  let draftBounds;
  let fittedBounds;
  let entries = [];

  function scale() {
    const horizontal = 256 * 2 ** zoom / 360;
    return { x: horizontal, y: horizontal / Math.cos(center.lat * Math.PI / 180) };
  }

  function project({ lat, lng }) {
    const factor = scale();
    return {
      x: container.clientWidth / 2 + (lng - center.lng) * factor.x,
      y: container.clientHeight / 2 - (lat - center.lat) * factor.y,
    };
  }

  function unproject(x, y) {
    const factor = scale();
    return {
      lat: center.lat - (y - container.clientHeight / 2) / factor.y,
      lng: center.lng + (x - container.clientWidth / 2) / factor.x,
    };
  }

  function positionRectangle(element, rectangle) {
    element.hidden = !rectangle;
    if (!rectangle) return;
    const topLeft = project({ lat: rectangle.north, lng: rectangle.west });
    const bottomRight = project({ lat: rectangle.south, lng: rectangle.east });
    Object.assign(element.style, {
      left: `${topLeft.x}px`, top: `${topLeft.y}px`,
      width: `${bottomRight.x - topLeft.x}px`, height: `${bottomRight.y - topLeft.y}px`,
    });
  }

  function draw() {
    positionRectangle(zone, bounds);
    positionRectangle(draft, draftBounds);
    for (const { point, element } of entries) {
      const { x, y } = project(point);
      element.style.left = `${x}px`;
      element.style.top = `${y}px`;
    }
  }

  function moveCamera(point, newZoom) {
    center = point;
    zoom = clampZoom(newZoom);
    draw();
    onZoom();
  }

  function setView(point, newZoom = zoom) {
    fittedBounds = null;
    moveCamera(point, newZoom);
  }

  function fit(rectangle) {
    fittedBounds = rectangle;
    if (!container.clientWidth || !container.clientHeight) return;
    const lat = (rectangle.south + rectangle.north) / 2;
    const lng = (rectangle.west + rectangle.east) / 2;
    const widthScale = container.clientWidth * 0.62 / (rectangle.east - rectangle.west);
    const heightScale = container.clientHeight * 0.64 * Math.cos(lat * Math.PI / 180) / (rectangle.north - rectangle.south);
    moveCamera({ lat, lng }, Math.log2(Math.min(widthScale, heightScale) * 360 / 256));
  }

  const controls = makeElement('div', 'schematic-controls');
  for (const [label, text, step] of [['Приблизить', '+', 1], ['Отдалить', '−', -1]]) {
    const button = makeElement('button', 'schematic-zoom');
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.textContent = text;
    button.addEventListener('click', () => setView(center, zoom + step));
    controls.append(button);
  }
  scene.append(controls);

  function pointerLocation(event) {
    const rect = container.getBoundingClientRect();
    return unproject(event.clientX - rect.left, event.clientY - rect.top);
  }

  container.addEventListener('click', (event) => {
    if (!event.target.closest('button')) onClick(pointerLocation(event));
  });
  container.addEventListener('pointermove', (event) => onMove(pointerLocation(event)));
  container.addEventListener('keydown', (event) => {
    if (event.target !== container) return;
    const movement = { ArrowLeft: [-70, 0], ArrowRight: [70, 0], ArrowUp: [0, -70], ArrowDown: [0, 70] }[event.key];
    if (!movement) return;
    event.preventDefault();
    const position = unproject(container.clientWidth / 2 + movement[0], container.clientHeight / 2 + movement[1]);
    position.lat = Math.min(79.9, Math.max(-79.9, position.lat));
    position.lng = Math.min(179.9, Math.max(-179.9, position.lng));
    setView(position);
  });
  new ResizeObserver(() => fittedBounds ? fit(fittedBounds) : draw()).observe(container);

  return {
    getCenter: () => center,
    getZoom: () => zoom,
    setView,
    fit,
    setZone: (value) => { bounds = value; draw(); },
    setDraft: (value) => { draftBounds = value; draw(); },
    setEntries: (value) => {
      entries = value;
      markers.replaceChildren(...entries.map(({ element }) => element));
      draw();
    },
    setDrawing: () => {},
  };
}
