#!/usr/bin/env node
/**
 * Servidor MCP para la API Web de CAMMESA.
 * HINS Energía — complemento del skill `mercado-electrico-hins`.
 *
 * Escrito a partir de "API Web de CAMMESA — Documentación", versión 1.2 (30/03/2021).
 *
 * Dos modos:
 *   - Sin credenciales: endpoints abiertos (demanda, generación, publicaciones
 *     públicas y especiales). Cubre precios de mercado, costos marginales y
 *     programación estacional, que es lo que más envejece en el skill.
 *   - Con credenciales de agente: suma las publicaciones seguras (DTE y afines).
 *
 * Variables de entorno (ver .env.example):
 *   CAMMESA_USER, CAMMESA_PASSWORD   credenciales de agente (opcionales)
 *   CAMMESA_CLIENT_ID                por defecto "cds"
 *   CAMMESA_CLIENT_SECRET            el publicado en la documentación de CAMMESA
 *   CAMMESA_TIMEOUT_MS               por defecto 30000
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

// ---------------------------------------------------------------- constantes

const DEMANDA = "https://api.cammesa.com/demanda-svc";
const PUB = "https://api.cammesa.com/pub-svc";
const KEYCLOAK =
  "https://keycloak.cammesa.com/auth/realms/Cammesa/protocol/openid-connect";

const CLIENT_ID = process.env.CAMMESA_CLIENT_ID || "cds";
const CLIENT_SECRET =
  process.env.CAMMESA_CLIENT_SECRET || "2b67241d-11e5-4ef9-90fb-ae8aae195c6b";
const USER = process.env.CAMMESA_USER || "";
const PASSWORD = process.env.CAMMESA_PASSWORD || "";
const TIMEOUT_MS = Number(process.env.CAMMESA_TIMEOUT_MS || 30000);

const TIENE_CREDENCIALES = Boolean(USER && PASSWORD);

/** Publicaciones especiales abiertas: nemo -> segmento de URI.
 *  Lista verificada contra catalogoPublicacionesVigentes el 08/12/2026. */
const ESPECIALES = {
  PRECIOS_MERCADO_DEF: "precioMercadoDef",
  PRECIOS_MERCADO_PD: "precioMercadoPD",
  PRECIOS_MERCADO_REDESP: "precioMercadoRedesp",
  COSTOS_MARGINALES_OPERADOS: "costoMarginal",
  CUBRIMIENTO_PICO: "cubrimientoPico",
  PERTURBACIONES_SADI_UNIF: "perturbacionesSadiTodas",
  CUENCAS_DHIDRAULICOS_UNIF: "cuencasDatosHidraulicos",
  CAUDALES_SEMANALES: "caudalesSemanales",
  CONSUMO_DIARIO_GAS: "consumoGas",
  CONSUMO_GAS_CD: "consumoGasCD",
  CONSUMO_GAS_PD: "consumoGasPD",
  CONSUMO_GAS_PD_PLAN_GAS: "consumoGasPDPlanGas",
};

/** Tope no documentado: el endpoint de especiales rechaza rangos de 5 dias o mas. */
const MAX_DIAS_ESPECIAL = 4;

/** Publicaciones públicas de uso frecuente para HINS (nemo -> para qué sirve). */
const PUBLICAS = {
  PROGRAMACION_ESTACIONAL: "Programación Estacional (PED y reprogramaciones)",
  PROGRAMACION_SEMANAL_UNIF: "Programación semanal",
  PROGRAMACION_DIARIA: "Programación diaria",
  INFORME_OPERATIVO: "Informe Operativo",
  PARTE_POST_OPERATIVO_UNIF: "Parte Post Operativo",
  INFORME_ANUAL_UNIF: "Informe Anual MEM y MEMSP",
  VALOR_HORARIO_CONTRATO: "Valores horarios de contratos",
  BOL_SEMANAL_OPERADOS: "Boletín Semanal Op. SADI",
  DESPACHO_GENERACION_COMBUSTIBLES: "Despacho de generación y combustibles",
  RESERVAS_CORTO_PLAZO: "Asignación de reservas de corto plazo",
  REMUNERACION_TRANS_ELECTRICA: "Base de datos para remuneración del transporte",
};

// ------------------------------------------------------------------- helpers

class ErrorCammesa extends Error {
  constructor(mensaje, detalle) {
    super(mensaje);
    this.detalle = detalle;
  }
}

async function pedir(url, opciones = {}) {
  const corte = AbortSignal.timeout(TIMEOUT_MS);
  let respuesta;
  try {
    respuesta = await fetch(url, { ...opciones, signal: corte });
  } catch (e) {
    throw new ErrorCammesa(
      `No se pudo alcanzar ${new URL(url).host}. Revisá conectividad y si el host está habilitado en la red desde donde corre el servidor.`,
      String(e && e.message ? e.message : e)
    );
  }
  const texto = await respuesta.text();
  if (!respuesta.ok) {
    throw new ErrorCammesa(
      `CAMMESA respondió ${respuesta.status} en ${new URL(url).pathname}`,
      texto.slice(0, 600)
    );
  }
  try {
    return JSON.parse(texto);
  } catch {
    return texto;
  }
}

// --------------------------------------------------------------- credenciales

/**
 * La documentación advierte que la cantidad de sesiones simultáneas es limitada
 * y pide hacer logout al terminar. Por eso cacheamos el token y cerramos sesión
 * al salir, en vez de loguearnos en cada llamada.
 */
let sesion = null; // { access_token, refresh_token, vence }

async function login() {
  if (!TIENE_CREDENCIALES) {
    throw new ErrorCammesa(
      "Esta publicación es segura y requiere cuenta de agente de CAMMESA. " +
        "Configurá CAMMESA_USER y CAMMESA_PASSWORD. El alta se pide en " +
        "https://cammesaweb.cammesa.com/solicitud-de-usuario-y-clave/ con formulario firmado por un apoderado."
    );
  }
  if (sesion && Date.now() < sesion.vence - 15000) return sesion.access_token;

  const cuerpo = new URLSearchParams({
    username: USER,
    password: PASSWORD,
    grant_type: "password",
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
  });
  const r = await pedir(`${KEYCLOAK}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: cuerpo,
  });
  if (!r || !r.access_token) {
    throw new ErrorCammesa(
      "CAMMESA no devolvió token. Credenciales inválidas o cuenta sin acceso a la aplicación 'Portal Web CAMMESA'.",
      JSON.stringify(r).slice(0, 400)
    );
  }
  sesion = {
    access_token: r.access_token,
    refresh_token: r.refresh_token,
    vence: Date.now() + (r.expires_in || 300) * 1000,
  };
  return sesion.access_token;
}

async function logout() {
  if (!sesion || !sesion.refresh_token) return;
  const refresh = sesion.refresh_token;
  sesion = null;
  try {
    await fetch(`${KEYCLOAK}/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        refresh_token: refresh,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
      }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    // el logout es cortesía con CAMMESA; si falla no rompemos nada
  }
}

// ------------------------------------------------------------------ fechas

/** CAMMESA espera ISO con offset, p. ej. 2026-12-01T00:00:00.000-03:00 */
function aIso(fecha, finDelDia = false) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
    throw new ErrorCammesa(`Fecha inválida: "${fecha}". Usá AAAA-MM-DD.`);
  }
  const hora = finDelDia ? "23:59:59.999" : "00:00:00.000";
  return `${fecha}T${hora}-03:00`;
}


/** Parte [desde, hasta] en ventanas de a lo sumo MAX_DIAS_ESPECIAL dias. */
function ventanas(desde, hasta) {
  const ini = new Date(`${desde}T12:00:00Z`), fin = new Date(`${hasta}T12:00:00Z`);
  if (isNaN(ini) || isNaN(fin)) throw new ErrorCammesa("Fechas invalidas. Usa AAAA-MM-DD.");
  if (fin < ini) throw new ErrorCammesa("'hasta' es anterior a 'desde'.");
  const salida = [];
  for (let a = new Date(ini); a <= fin; a.setUTCDate(a.getUTCDate() + MAX_DIAS_ESPECIAL)) {
    const b = new Date(a);
    b.setUTCDate(b.getUTCDate() + MAX_DIAS_ESPECIAL - 1);
    salida.push([a.toISOString().slice(0, 10), (b > fin ? fin : b).toISOString().slice(0, 10)]);
    if (salida.length > 80) throw new ErrorCammesa("Rango demasiado largo: pedi como mucho un ano por llamada.");
  }
  return salida;
}

/** CAMMESA limita los especiales a menos de 5 dias: pedimos por ventanas y unimos. */
async function especialPorVentanas(uri, desde, hasta) {
  const partes = ventanas(desde, hasta);
  const todo = [];
  for (const [a, b] of partes) {
    const q = new URLSearchParams({ fechadesde: aIso(a), fechahasta: aIso(b, true) });
    const r = await pedir(`${PUB}/public/especial/${uri}?${q}`);
    if (Array.isArray(r)) todo.push(...r);
    else if (r && r.error_code) throw new ErrorCammesa(r.message || "CAMMESA rechazo la consulta", JSON.stringify(r));
    else if (r) todo.push(r);
  }
  return { ventanas: partes.length, items: todo.length, datos: todo };
}

// ------------------------------------------------------------------- tools

const HERRAMIENTAS = [
  {
    name: "cammesa_precios_mercado",
    description:
      "Precios del mercado publicados por CAMMESA (definitivos, de programación diaria o de redespacho) y costos marginales operados. Es la fuente oficial para el precio spot y el monómico. El servidor parte rangos largos en ventanas de 4 días, porque CAMMESA rechaza pedidos de 5 días o más. No requiere credenciales.",
    inputSchema: {
      type: "object",
      properties: {
        serie: {
          type: "string",
          enum: [
            "PRECIOS_MERCADO_DEF",
            "PRECIOS_MERCADO_PD",
            "PRECIOS_MERCADO_REDESP",
            "COSTOS_MARGINALES_OPERADOS",
          ],
          description:
            "PRECIOS_MERCADO_DEF son los definitivos; usá esa salvo que necesites programación diaria o redespacho.",
        },
        desde: { type: "string", description: "AAAA-MM-DD" },
        hasta: { type: "string", description: "AAAA-MM-DD" },
      },
      required: ["serie", "desde", "hasta"],
    },
  },
  {
    name: "cammesa_publicacion_especial",
    description:
      "Trae cualquier publicación 'pública especial' de CAMMESA por su nemo: cubrimiento de pico, perturbaciones del SADI, cuencas e hidráulicos, caudales semanales, consumos de gas. No requiere credenciales.",
    inputSchema: {
      type: "object",
      properties: {
        nemo: { type: "string", enum: Object.keys(ESPECIALES) },
        desde: { type: "string", description: "AAAA-MM-DD" },
        hasta: { type: "string", description: "AAAA-MM-DD" },
      },
      required: ["nemo", "desde", "hasta"],
    },
  },
  {
    name: "cammesa_buscar_publicaciones",
    description:
      "Busca documentos publicados por CAMMESA por nemo y rango de fechas, y devuelve sus adjuntos. Sirve para la Programación Estacional, el Informe Operativo, el Parte Post Operativo y el Informe Anual. Las publicaciones seguras (DTE y afines) requieren cuenta de agente.",
    inputSchema: {
      type: "object",
      properties: {
        nemo: {
          type: "string",
          description:
            "Por ejemplo PROGRAMACION_ESTACIONAL, INFORME_OPERATIVO, PARTE_POST_OPERATIVO_UNIF, INFORME_ANUAL_UNIF, DTE_UNIF (segura).",
        },
        desde: { type: "string", description: "AAAA-MM-DD" },
        hasta: { type: "string", description: "AAAA-MM-DD" },
        seguro: {
          type: "boolean",
          description:
            "true para publicaciones seguras (requiere credenciales). Por defecto false.",
        },
      },
      required: ["nemo", "desde", "hasta"],
    },
  },
  {
    name: "cammesa_catalogo",
    description:
      "Catálogo de publicaciones vigentes de CAMMESA, con sus nemos. Útil para descubrir qué hay disponible antes de pedir una publicación. No requiere credenciales.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "cammesa_regiones",
    description:
      "Lista las regiones de demanda del SADI con su código, para usar en cammesa_demanda y cammesa_generacion. No requiere credenciales.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "cammesa_demanda",
    description:
      "Demanda real y prevista del SADI, con temperatura, para una región. No requiere credenciales.",
    inputSchema: {
      type: "object",
      properties: {
        region: {
          type: "number",
          description:
            "Código de región (ver cammesa_regiones). 1002 suele ser el total del SADI.",
        },
        fecha: {
          type: "string",
          description: "AAAA-MM-DD. Si se omite, el día en curso.",
        },
      },
      required: ["region"],
    },
  },
  {
    name: "cammesa_generacion",
    description:
      "Generación real por tipo de fuente para una región del SADI. Sirve para participación renovable y matriz del mes. No requiere credenciales.",
    inputSchema: {
      type: "object",
      properties: {
        region: { type: "number", description: "Código de región." },
        fecha: { type: "string", description: "AAAA-MM-DD. Si se omite, el día en curso." },
      },
      required: ["region"],
    },
  },
  {
    name: "cammesa_estado",
    description:
      "Dice si el servidor tiene credenciales de agente configuradas y qué endpoints puede usar. Útil para diagnosticar antes de pedir una publicación segura.",
    inputSchema: { type: "object", properties: {} },
  },
];

// ---------------------------------------------------------------- ejecución

async function ejecutar(nombre, args) {
  switch (nombre) {
    case "cammesa_estado": {
      return {
        credenciales: TIENE_CREDENCIALES ? "configuradas" : "no configuradas",
        disponible_sin_credenciales: [
          "precios de mercado y costos marginales",
          "publicaciones especiales",
          "publicaciones públicas (programación estacional, informes)",
          "demanda y generación",
        ],
        requiere_credenciales: ["publicaciones seguras (DTE_UNIF y afines)"],
        alta_de_cuenta:
          "https://cammesaweb.cammesa.com/solicitud-de-usuario-y-clave/",
      };
    }

    case "cammesa_precios_mercado":
    case "cammesa_publicacion_especial": {
      const nemo = args.serie || args.nemo;
      const uri = ESPECIALES[nemo];
      if (!uri) throw new ErrorCammesa(`Nemo especial desconocido: ${nemo}`);
      return await especialPorVentanas(uri, args.desde, args.hasta);
    }

    case "cammesa_buscar_publicaciones": {
      const q = new URLSearchParams({
        fechadesde: aIso(args.desde),
        fechahasta: aIso(args.hasta, true),
        nemo: args.nemo,
      });
      if (args.seguro) {
        const token = await login();
        return await pedir(`${PUB}/secure/findDocumentosByNemoRango?${q}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
      }
      return await pedir(`${PUB}/public/findDocumentosByNemoRango?${q}`);
    }

    case "cammesa_catalogo":
      return await pedir(`${PUB}/public/catalogoPublicacionesVigentes`);

    case "cammesa_regiones":
      return await pedir(`${DEMANDA}/demanda/RegionesDemanda`);

    case "cammesa_demanda": {
      const q = new URLSearchParams({ id_region: String(args.region) });
      if (args.fecha) q.set("fecha", args.fecha);
      return await pedir(`${DEMANDA}/demanda/ObtieneDemandaYTemperaturaRegion?${q}`);
    }

    case "cammesa_generacion": {
      const q = new URLSearchParams({ id_region: String(args.region) });
      if (args.fecha) q.set("fecha", args.fecha);
      return await pedir(`${DEMANDA}/generacion/ObtieneGeneracioEnergiaPorRegion?${q}`);
    }

    default:
      throw new ErrorCammesa(`Herramienta desconocida: ${nombre}`);
  }
}

// ------------------------------------------------------------------ servidor

function crearServidor() {
  const servidor = new Server(
    { name: "cammesa", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );

servidor.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: HERRAMIENTAS,
}));

servidor.setRequestHandler(CallToolRequestSchema, async (peticion) => {
  const { name, arguments: args } = peticion.params;
  try {
    const datos = await ejecutar(name, args || {});
    const texto =
      typeof datos === "string" ? datos : JSON.stringify(datos, null, 2);
    // Un recorte generoso: las publicaciones largas se truncan avisando.
    const LIMITE = 180000;
    const recortado = texto.length > LIMITE;
    return {
      content: [
        {
          type: "text",
          text: recortado
            ? texto.slice(0, LIMITE) +
              `\n\n[recortado: la respuesta tenía ${texto.length} caracteres. Acotá el rango de fechas.]`
            : texto,
        },
      ],
    };
  } catch (e) {
    const detalle = e instanceof ErrorCammesa && e.detalle ? `\n${e.detalle}` : "";
    return {
      isError: true,
      content: [{ type: "text", text: `${e.message}${detalle}` }],
    };
  }
});

  return servidor;
}

async function cerrar() {
  await logout();
  process.exit(0);
}
process.on("SIGINT", cerrar);
process.on("SIGTERM", cerrar);

// Dos modos de arranque.
//   stdio (por defecto): lo lanza el cliente MCP en la misma máquina.
//   http: corre como servicio y lo usa toda la organización.
const MODO = (process.env.CAMMESA_MCP_MODE || "stdio").toLowerCase();
const PUERTO = Number(process.env.PORT || 8080);
const TOKEN = process.env.CAMMESA_MCP_TOKEN || "";

if (MODO === "http") {
  const { createServer } = await import("node:http");
  const { StreamableHTTPServerTransport } = await import(
    "@modelcontextprotocol/sdk/server/streamableHttp.js"
  );

  if (!TOKEN) {
    console.error(
      "AVISO: CAMMESA_MCP_TOKEN está vacío. El servicio queda abierto a cualquiera " +
        "que alcance el puerto. Poné un token antes de exponerlo fuera de la red interna."
    );
  }

  const registrar = (req, estado, nota) =>
    console.error(
      `${new Date().toISOString()} ${req.method} ${req.url} -> ${estado}` +
        (nota ? ` (${nota})` : "")
    );

  createServer(async (req, res) => {
    const ruta = (req.url || "").split("?")[0];

    if (ruta === "/health") {
      registrar(req, 200);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          servicio: "cammesa-mcp",
          credenciales_agente: TIENE_CREDENCIALES,
        })
      );
      return;
    }

    if (ruta !== "/mcp") {
      registrar(req, 404);
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Usá /mcp" }));
      return;
    }

    if (TOKEN) {
      const dado = (req.headers.authorization || "").replace(/^Bearer /i, "");
      if (dado !== TOKEN) {
        registrar(req, 401, "token");
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Token inválido o ausente" }));
        return;
      }
    }

    // Sin estado: no hay stream que mantener abierto ni sesión que cerrar.
    if (req.method !== "POST") {
      registrar(req, 405);
      res.writeHead(405, {
        "Content-Type": "application/json",
        Allow: "POST",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Usá POST contra /mcp." },
          id: null,
        })
      );
      return;
    }

    let crudo = "";
    let servidor;
    let transporte;
    try {
      for await (const trozo of req) {
        crudo += trozo;
        if (crudo.length > 2_000_000) {
          registrar(req, 413);
          res.writeHead(413).end();
          return;
        }
      }
      // Un servidor y un transporte nuevos por pedido: en modo sin estado el
      // transporte queda atado a una respuesta y no se puede reutilizar.
      servidor = crearServidor();
      transporte = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on("close", () => {
        transporte.close().catch(() => {});
        servidor.close().catch(() => {});
      });
      await servidor.connect(transporte);
      await transporte.handleRequest(
        req,
        res,
        crudo ? JSON.parse(crudo) : undefined
      );
      registrar(req, res.statusCode);
    } catch (e) {
      const motivo = String(e && e.message ? e.message : e);
      registrar(req, res.headersSent ? res.statusCode : 400, motivo);
      if (!res.headersSent) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: motivo }));
      }
    }
  }).listen(PUERTO, () => {
    console.error(
      `cammesa-mcp escuchando en :${PUERTO}/mcp — credenciales de agente: ${
        TIENE_CREDENCIALES ? "sí" : "no"
      } — token: ${TOKEN ? "sí" : "NO"}`
    );
  });
} else {
  const servidor = crearServidor();
  const transporte = new StdioServerTransport();
  await servidor.connect(transporte);
  console.error(
    `cammesa-mcp listo (stdio) — credenciales de agente: ${
      TIENE_CREDENCIALES ? "sí" : "no"
    }`
  );
}

export { ESPECIALES, PUBLICAS, aIso, HERRAMIENTAS };
