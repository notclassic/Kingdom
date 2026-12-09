/*
 * Kingdom Bot - Módulo NOTIFICACIONES
 * --------------------------------------------------
 * Ya no escribe en data.json. El dedup de "ya avisé esta tarea" vivía
 * antes en task.alertSent dentro de data.json, y ese mismo campo lo usa
 * también el dashboard (app.js) para su propio sistema de alertas por
 * email — dos sistemas distintos pisándose el mismo campo. Ahora el
 * estado de qué se avisó por Telegram vive en tg_state.json, separado
 * y exclusivo de estos bots.
 */
const TELEGRAM_TOKEN   = process.env.TELEGRAM_TOKEN;
const GH_TOKEN         = process.env.GITHUB_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const REPO_OWNER  = process.env.GITHUB_OWNER || 'notclassic';
const REPO_NAME   = process.env.GITHUB_REPO || 'Kingdom';
const BRANCH      = 'main';
const DATA_PATH   = 'data.json';
const STATE_PATH  = 'tg_state.json';
const TG = 'https://api.telegram.org/bot' + TELEGRAM_TOKEN;
const GH_HEADERS = { authorization: 'Bearer ' + GH_TOKEN, accept: 'application/vnd.github+json' };

function ghUrl(path) {
  return 'https://api.github.com/repos/' + REPO_OWNER + '/' + REPO_NAME + '/contents/' + path;
}

// ---------- Red: reintentos y diagnóstico (08-12-2026) ----------
// Antes, un corte de red de un segundo botaba la corrida entera con un
// "fetch failed" que no decía nada. Ahora cada llamada se intenta hasta 3
// veces y, si igual falla, el log dice por qué.
const ESPERAS_MS = [1500, 4000];   // pausa antes del 2º y del 3er intento
const TIMEOUT_MS = 15000;          // tope por llamada

function dormir(ms) { return new Promise(res => setTimeout(res, ms)); }

// La causa real de un "fetch failed" (ECONNRESET, ETIMEDOUT, ENOTFOUND...)
// viene en e.cause; e.message solo no sirve para diagnosticar.
function causa(e) {
  const c = e && e.cause;
  const extra = c ? (c.code || c.message || '') : '';
  return ((e && e.message) || String(e)) + (extra ? ' [' + extra + ']' : '');
}

// fetch con reintentos. Repite ante un corte de red y ante respuestas 429 o
// 5xx, que son fallas pasajeras del otro lado. Cualquier otra respuesta se
// devuelve tal cual, para que la trate quien llama. `etiqueta` es lo que sale
// en el log: la URL nunca se escribe (la de Telegram lleva el token).
async function fetchR(etiqueta, url, opciones) {
  for (let intento = 1; ; intento++) {
    let espera = ESPERAS_MS[intento - 1];      // undefined en el último intento
    try {
      const r = await fetch(url, { ...opciones, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const pasajero = r.status === 429 || r.status >= 500;
      if (!pasajero || espera === undefined) return r;
      // Si el servidor dice cuánto esperar, se respeta; si pide mucho, no se
      // insiste: lo resuelve la próxima corrida.
      let pide = Number(r.headers.get('retry-after')) || 0;
      if (!pide && r.status === 429) {
        const j = await r.clone().json().catch(() => null);
        pide = (j && j.parameters && Number(j.parameters.retry_after)) || 0;
      }
      if (pide > 20) return r;
      if (pide > 0) espera = pide * 1000;
      console.log('[NOTIF BOT] ' + etiqueta + ': HTTP ' + r.status + '; reintento ' + intento + ' de ' + ESPERAS_MS.length);
      if (r.body) await r.body.cancel().catch(() => {});
    } catch (e) {
      if (espera === undefined) throw e;
      console.log('[NOTIF BOT] ' + etiqueta + ': ' + causa(e) + '; reintento ' + intento + ' de ' + ESPERAS_MS.length);
    }
    await dormir(espera);
  }
}

// Lee un JSON del repo. Solo "no existe" (404, confirmado dos veces) devuelve
// el valor por defecto. Cualquier otra falla corta la corrida ANTES de enviar
// nada: la versión anterior seguía con el estado vacío, creía que nunca había
// avisado y reenviaba todas las alertas juntas (pasó 13 veces entre julio y
// septiembre de 2026, la última con 81 avisos de una vez).
async function getJsonFile(path, fallback) {
  let r = await fetchR('leer ' + path, ghUrl(path) + '?ref=' + BRANCH, { headers: GH_HEADERS });
  if (r.status === 404) {
    await dormir(2000);
    r = await fetchR('leer ' + path, ghUrl(path) + '?ref=' + BRANCH, { headers: GH_HEADERS });
    if (r.status === 404) return { data: fallback, sha: null };
  }
  if (!r.ok) throw new Error('No pude leer ' + path + ' (HTTP ' + r.status + '); no envío nada en esta corrida');
  const j = await r.json();
  return { data: JSON.parse(Buffer.from(j.content, 'base64').toString('utf8')), sha: j.sha };
}

async function putJsonFile(path, data, sha, message) {
  const body = {
    message: message,
    content: Buffer.from(JSON.stringify(data, null, 2)).toString('base64'),
    branch: BRANCH
  };
  if (sha) body.sha = sha;
  return fetchR('guardar ' + path, ghUrl(path), {
    method: 'PUT',
    headers: { ...GH_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

// Guarda tg_state.json tolerando que el bot de audio lo haya escrito entre
// nuestra lectura y nuestro guardado (conflicto de sha -> 409/422): relee,
// fusiona y reintenta una vez. Evita perder el offset o los flags de aviso.
async function putStateConReintento(state, sha, message) {
  let r = await putJsonFile(STATE_PATH, state, sha, message);
  if (r.status === 409 || r.status === 422) {
    console.log('[NOTIF BOT] Conflicto guardando tg_state.json; releyendo y fusionando...');
    const fresco = await getJsonFile(STATE_PATH, {});
    const remoto = fresco.data || {};
    const merged = {
      ...remoto,
      ...state,
      lastOffset: Math.max(remoto.lastOffset || 0, state.lastOffset || 0),
      dueAlerted: { ...(remoto.dueAlerted || {}), ...(state.dueAlerted || {}) },
      doneAlerted: { ...(remoto.doneAlerted || {}), ...(state.doneAlerted || {}) },
      alertMsgs: { ...(remoto.alertMsgs || {}), ...(state.alertMsgs || {}) }
    };
    r = await putJsonFile(STATE_PATH, merged, fresco.sha, message + ' (merge por conflicto)');
  }
  return r;
}

function taskKeyboard(taskId) {
  return {
    inline_keyboard: [
      [
        { text: '✅ Ya está', callback_data: 'done_' + taskId },
        { text: '📅 +1 día',  callback_data: 'postpone1_' + taskId },
        { text: '📅 +1 sem',  callback_data: 'postpone7_' + taskId }
      ],
      [
        { text: '📅 Elegir fecha y hora', callback_data: 'pickdate_' + taskId }
      ]
    ]
  };
}

// Telegram rechaza los textos de más de 4096 caracteres. Se recorta antes,
// sin partir un emoji por la mitad.
function recortar(texto) {
  let t = String(texto);
  if (t.length <= 4000) return t;
  t = t.slice(0, 3999);
  const ultimo = t.charCodeAt(t.length - 1);
  if (ultimo >= 0xD800 && ultimo <= 0xDBFF) t = t.slice(0, -1);
  return t + '…';
}

let enviosFallidos = 0;      // avisos que Telegram no aceptó en esta corrida
let telegramCaido = false;   // tras una falla general no se sigue insistiendo

// Envía y devuelve el message_id, o null si Telegram no aceptó el mensaje.
// No lanza error: un envío fallido no debe botar la corrida ni hacer perder
// el registro de los avisos que sí salieron.
async function sendMsg(text, replyMarkup) {
  if (telegramCaido) { enviosFallidos++; return null; }
  const body = { chat_id: TELEGRAM_CHAT_ID, text: recortar(text) };
  if (replyMarkup) body.reply_markup = replyMarkup;
  try {
    const r = await fetchR('Telegram', TG + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => null);
    if (j && j.ok && j.result) return j.result.message_id;
    console.error('[NOTIF BOT] Telegram no aceptó un aviso (HTTP ' + r.status + '): ' + ((j && j.description) || 'sin detalle'));
    // Un 400 es problema de ese mensaje puntual. Cualquier otro rechazo
    // (token, bloqueo, límite, caída) afecta también a los que siguen.
    if (r.status !== 400) telegramCaido = true;
  } catch (e) {
    console.error('[NOTIF BOT] No pude hablar con Telegram: ' + causa(e));
    telegramCaido = true;
  }
  enviosFallidos++;
  return null;
}

// Registra mensaje->tarea en el estado para que una respuesta al mensaje
// pueda reprogramar la tarea. Se podan los más viejos para no crecer infinito.
function registrarMsgTarea(state, messageId, taskId) {
  if (!messageId) return;
  state.alertMsgs = state.alertMsgs || {};
  state.alertMsgs[messageId] = taskId;
  const keys = Object.keys(state.alertMsgs);
  if (keys.length > 150) {
    keys.slice(0, keys.length - 150).forEach(k => delete state.alertMsgs[k]);
  }
}

async function main() {
  console.log('[NOTIF BOT] Iniciando revision...');

  const { data, sha: dataSha } = await getJsonFile(DATA_PATH, null);
  if (!data) { console.log('[NOTIF BOT] No hay data.json aún.'); return; }

  const { data: state, sha: stateSha } = await getJsonFile(STATE_PATH, { lastOffset: 0, dueAlerted: {}, doneAlerted: {} });
  state.dueAlerted = state.dueAlerted || {};
  state.doneAlerted = state.doneAlerted || {};

  let huboCambiosEstado = false;

  // "Hoy" en zona horaria de Chile. El runner corre en UTC (3-4 hs adelantado):
  // sin esto, desde las ~20-21 hs de Chile el bot ya cree que es mañana y
  // manda "vence HOY" / "VENCIDA" un día antes de tiempo.
  const hoyStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Santiago' });
  const hoy = new Date(hoyStr + 'T00:00:00');

  // Escalones de aviso: 1 = "vence mañana", 2 = "vence HOY", 3 = "VENCIDA".
  // Se avisa solo cuando la tarea SUBE de escalón, así recibís hasta 3 avisos
  // escalonados por tarea en vez de uno solo para siempre.
  // Compatibilidad: los valores `true` guardados por la versión anterior se
  // tratan como escalón 3 (ya totalmente avisada) para no repetir todo.
  function escalon(diffDias) {
    if (diffDias < 0) return 3;
    if (diffDias === 0) return 2;
    if (diffDias === 1) return 1;
    return 0;
  }
  function escalonGuardado(v) {
    if (v === true) return 3;
    return (typeof v === 'number') ? v : 0;
  }

  for (const task of (data.tasks || [])) {
    // 1. Avisar si se completó una tarea
    // Solo se marca como avisada si Telegram aceptó el mensaje. Si no, queda
    // pendiente y la próxima corrida lo vuelve a intentar (antes se marcaba
    // igual y ese aviso no llegaba nunca).
    if (task.done && !state.doneAlerted[task.id]) {
      const idHecha = await sendMsg('🎉 ¡Bien hecho! Completaste: ' + task.text);
      if (idHecha) {
        state.doneAlerted[task.id] = true;
        huboCambiosEstado = true;
      }
    }

    // 2. Avisar sobre fechas de vencimiento, por escalón
    if (!task.done && task.dueDate && task.dueDate !== '') {
      const partes = task.dueDate.split('-');
      const fechaTarea = new Date(partes[0], partes[1] - 1, partes[2]);
      fechaTarea.setHours(0,0,0,0);

      const diffDias = Math.round((fechaTarea - hoy) / (1000 * 60 * 60 * 24));
      const actual = escalon(diffDias);
      const previo = escalonGuardado(state.dueAlerted[task.id]);

      if (actual > previo) {
        let msgId = null;
        if (actual === 3) {
          msgId = await sendMsg('🚨 ¡TAREA VENCIDA! ' + task.text + ' (Venció el ' + task.dueDate + ')', taskKeyboard(task.id));
        } else if (actual === 2) {
          msgId = await sendMsg('⏰ ¡Vence HOY! ' + task.text, taskKeyboard(task.id));
        } else {
          msgId = await sendMsg('📅 Mañana vence: ' + task.text, taskKeyboard(task.id));
        }
        if (msgId) {
          registrarMsgTarea(state, msgId, task.id);
          state.dueAlerted[task.id] = actual;
          huboCambiosEstado = true;
        }
      }
    }
  }

  if (huboCambiosEstado) {
    const putRes = await putStateConReintento(state, stateSha, 'Bot Notif: estado de alertas actualizado');
    if (!putRes.ok) {
      const errBody = await putRes.text();
      console.error('[NOTIF BOT] Falló el guardado de tg_state.json (' + putRes.status + '): ' + errBody);
      process.exit(1);
    }
    console.log('[NOTIF BOT] Notificaciones enviadas, estado guardado.');
  } else if (!enviosFallidos) {
    console.log('[NOTIF BOT] Nada nuevo que notificar.');
  }

  // Corrida en rojo si quedó algo sin entregar: es la única forma de enterarse.
  if (enviosFallidos) {
    console.error('[NOTIF BOT] ' + enviosFallidos + ' aviso(s) sin entregar; quedan pendientes y se reintentan en la próxima corrida.');
    process.exit(1);
  }
}

main().catch(e => { console.error('[NOTIF BOT] ERROR:', causa(e)); process.exit(1); });
