"use client";

// Lien plateforme <-> boîtier ESP32 par MQTT : broker local (start.sh) d'abord, HiveMQ en secours.
// Les deux brokers sont reliés par un pont (iot/mosquitto.conf) : chaque côté peut être sur l'un ou l'autre.
// La plateforme publie le niveau d'alerte et l'état des yeux / de la bouche à chaque changement,
// plus un heartbeat toutes les secondes,
// et écoute le boîtier : appui sur le bouton (ack), journal des événements, état en ligne.
// Bouton pendant un niveau 3 : la plateforme arrête l'alerte et le dit au boîtier (champ ackSeq).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MqttClient } from "mqtt";
import type { Level } from "./engine";
import { appendAck, appendBox, appendLatency } from "./logStore";

const HIVEMQ = "wss://broker.hivemq.com:8884/mqtt";
const LOCAL = "ws://localhost:18832"; // port de iot/mosquitto.conf
const LOCAL_TIMEOUT_MS = 1500;
const RETRY_MS = 1000;
const STOP_REPEAT_MS = 3000;
const NO_SIGNS = { yeux: -1, bouche: -1 }; // caméra arrêtée

/** Brokers à essayer dans l'ordre : le local n'existe que sur l'ordinateur qui lance start.sh. */
const brokerUrls = () => (["localhost", "127.0.0.1"].includes(location.hostname) ? [LOCAL, HIVEMQ] : [HIVEMQ]);
/** Préfixe des topics : identique à PREFIXE dans iot/src/main.cpp. */
export const IOT_PREFIX = "drivealert/pfa-alae-01/";
const HEARTBEAT_MS = 1000; // resynchronise vite le boîtier si un message QoS 0 est perdu

export type BrokerStatus = "connexion" | "connecte" | "erreur";
/** Signes du visage envoyés en direct (1 = yeux fermés / bâillement). */
export type Signs = { yeux: 0 | 1; bouche: 0 | 1 };
export type Position = { lat: number; lon: number; precision: number };
/** État publié (retenu) par le boîtier ; enLigne:false est publié par le broker si l'ESP32 disparaît. */
export type BoxState = { enLigne: boolean; ip?: string; sos?: "whatsapp" | "simulation" };
export type BoxAck = { type: "alerte" | "pause"; niveau: number; temps: string; seq?: number; at: number };
export type BoxLog = { id: number; temps: string; evenement: string; niveau: number; detail: string };
/** Latence aller-retour plateforme -> broker -> ESP32 -> broker -> plateforme (ms). */
export type Latency = { last: number; avg: number; min: number; max: number; count: number };
const MAX_LOG = 30;

/** Libellés lisibles des événements du journal de l'ESP32 (iot/src/main.cpp). */
export const BOX_EVENT_LABEL: Record<string, string> = {
  DEMARRAGE: "Boîtier allumé",
  AUTOTEST: "Auto-test",
  WIFI_OK: "Wi-Fi connecté",
  WIFI_PERDU: "Wi-Fi perdu",
  MQTT_OK: "MQTT connecté",
  MQTT_PERDU: "MQTT perdu",
  CONNEXION: "Plateforme détectée",
  DECONNEXION: "Plateforme perdue",
  NIVEAU: "Niveau reçu",
  ACK: "Alerte vue (bouton)",
  PAUSE_RAPPEL: "Rappel de pause",
  PAUSE_OK: "Pause acceptée",
  PAUSE_ANNULEE: "Pause annulée",
  SOS_ENVOYE: "SOS WhatsApp envoyé",
  SOS_RAPPEL: "Rappel SOS envoyé",
  SOS_FIN: "Fin du SOS",
  SOS_ECHEC: "Échec du SOS",
};

/** onAlertAck : appelé dès que le conducteur appuie sur le bouton pendant une alerte (sans attendre React). */
export function useIot(version: "v1" | "v2", onAlertAck?: (niveau: number) => void) {
  const onAlertAckRef = useRef(onAlertAck);
  useEffect(() => {
    onAlertAckRef.current = onAlertAck;
  }, [onAlertAck]);
  /** Dernier appui reçu : renvoyé au boîtier pour qu'il ignore les messages plus anciens. */
  const ackSeqRef = useRef(0);
  const clientRef = useRef<MqttClient | null>(null);
  const alerteRef = useRef<{ niveau: Level; cause: string }>({ niveau: 0, cause: "" });
  const signsRef = useRef<Signs | null>(null); // null = caméra arrêtée
  const stoppedAtRef = useRef(-Infinity); // arrêt de la caméra
  const positionRef = useRef<Position | null>(null);
  /** Moment où l'alerte en cours a commencé (pour le temps de réaction du conducteur). */
  const alertSinceRef = useRef<number | null>(null);
  const [broker, setBroker] = useState<BrokerStatus>("connexion");
  const [brokerLocal, setBrokerLocal] = useState(false);
  const [brokerError, setBrokerError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ niveau: Level; at: number } | null>(null);
  const [position, setPosition] = useState<Position | null>(null);
  const [positionError, setPositionError] = useState<string | null>(null);
  const [box, setBox] = useState<BoxState | null>(null);
  const [lastAck, setLastAck] = useState<BoxAck | null>(null);
  const [log, setLog] = useState<BoxLog[]>([]);
  const [latency, setLatency] = useState<Latency | null>(null);

  /** Message envoyé au boîtier (alerte et heartbeat ont le même format). */
  const payload = useCallback(() => {
    const p = positionRef.current;
    // Caméra arrêtée : simple signe de vie, sans niveau. Sinon un onglet au repos remettrait à 0
    // l'alerte d'un autre onglet. Le niveau 0 est quand même répété quelques secondes après l'arrêt.
    const active = signsRef.current !== null || Date.now() - stoppedAtRef.current < STOP_REPEAT_MS;
    return JSON.stringify({
      ...(active ? { ...alerteRef.current, ...(signsRef.current ?? NO_SIGNS) } : {}),
      ackSeq: ackSeqRef.current,
      version,
      t: Date.now(),
      ...(p ? { lat: p.lat, lon: p.lon } : {}),
    });
  }, [version]);

  useEffect(() => {
    let cancelled = false;
    let client: MqttClient | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let nextId = 0;
    import("mqtt")
      .then((mod) => {
        if (cancelled) return;
        // Selon le bundler, connect est exporté directement ou sous « default ».
        const connect = mod.connect ?? (mod as unknown as { default: typeof mod }).default.connect;
        const urls = brokerUrls();
        const open = (i: number) => {
          const c = connect(urls[i], {
            clientId: `drivealert-web-${Math.random().toString(16).slice(2, 10)}`,
            reconnectPeriod: 0, // reconnexion gérée ici, pour réessayer le broker local en premier
            connectTimeout: urls[i] === LOCAL ? LOCAL_TIMEOUT_MS : 8000,
            keepalive: 15,
            queueQoSZero: false, // hors ligne : on n'envoie pas plus tard des niveaux périmés
          });
          client = c;
          clientRef.current = c;
          let connected = false;
          c.on("connect", () => {
            connected = true;
            setBroker("connecte");
            setBrokerLocal(urls[i] === LOCAL);
            setBrokerError(null);
            c.subscribe([IOT_PREFIX + "etat", IOT_PREFIX + "ack", IOT_PREFIX + "journal", IOT_PREFIX + "recu"]);
          });
          c.on("message", (topic, raw) => {
            if (raw.length === 0) {
              if (topic === IOT_PREFIX + "etat") setBox(null); // état retenu effacé
              return;
            }
            let data: Record<string, unknown>;
            try {
              data = JSON.parse(raw.toString());
            } catch {
              return;
            }
            const name = topic.slice(IOT_PREFIX.length);
            if (name === "etat") setBox(data as BoxState);
            else if (name === "ack") {
              const ack = { ...(data as Omit<BoxAck, "at">), at: Date.now() };
              if (typeof ack.seq === "number") ackSeqRef.current = ack.seq;
              if (ack.type === "alerte") onAlertAckRef.current?.(ack.niveau); // arrêt immédiat de l'alerte
              setLastAck(ack);
              const since = alertSinceRef.current;
              appendAck({
                at: ack.at,
                type: ack.type,
                niveau: ack.niveau,
                reactionMs: ack.type === "alerte" && since ? ack.at - since : null,
              });
            } else if (name === "recu" && typeof data.t === "number") {
              const ms = Date.now() - data.t;
              appendLatency({ at: Date.now(), ms });
              setLatency((l) =>
                l
                  ? {
                      last: ms,
                      avg: (l.avg * l.count + ms) / (l.count + 1),
                      min: Math.min(l.min, ms),
                      max: Math.max(l.max, ms),
                      count: l.count + 1,
                    }
                  : { last: ms, avg: ms, min: ms, max: ms, count: 1 },
              );
            } else if (name === "journal") {
              const entry = data as Omit<BoxLog, "id">;
              setLog((prev) => [{ ...entry, id: nextId++ }, ...prev].slice(0, MAX_LOG));
              appendBox({ ...entry, at: Date.now() });
            }
          });
          const last = i === urls.length - 1;
          let closed = false;
          c.on("close", () => {
            if (closed || cancelled) return;
            closed = true;
            c.end(true);
            setBroker("connexion");
            // Broker local absent : HiveMQ tout de suite. Coupure ou échec de HiveMQ : on repart du début.
            if (!connected && !last) open(i + 1);
            else retry = setTimeout(() => open(0), RETRY_MS);
          });
          c.on("error", (e) => {
            if (last) setBrokerError(e.message); // un broker local absent n'est pas une erreur
          });
        };
        open(0);
      })
      .catch((e: Error) => {
        setBroker("erreur");
        setBrokerError(e.message);
      });

    const heartbeat = setInterval(() => {
      const c = clientRef.current;
      if (c?.connected) c.publish(IOT_PREFIX + "heartbeat", payload());
    }, HEARTBEAT_MS);

    return () => {
      cancelled = true;
      clearInterval(heartbeat);
      clearTimeout(retry);
      client?.end(true);
      clientRef.current = null;
    };
  }, [payload]);

  /** Envoie une alerte de test (niveau inchangé) pour mesurer la latence avec le boîtier. */
  const ping = useCallback(() => {
    const c = clientRef.current;
    if (c?.connected) c.publish(IOT_PREFIX + "alerte", payload());
  }, [payload]);

  /** À appeler quand le niveau change : prévient le boîtier tout de suite. */
  const publishLevel = useCallback(
    (niveau: Level, cause: string) => {
      if (niveau === 0) alertSinceRef.current = null;
      else if (alerteRef.current.niveau === 0) alertSinceRef.current = Date.now();
      alerteRef.current = { niveau, cause };
      const c = clientRef.current;
      if (!c?.connected) return;
      c.publish(IOT_PREFIX + "alerte", payload()); // QoS 0 : le plus rapide (le heartbeat corrige une perte)
      setSent({ niveau, at: Date.now() });
    },
    [payload],
  );

  /** À appeler quand les yeux ou la bouche changent d'état : message minuscule, envoyé tout de suite. */
  const publishSigns = useCallback((signs: Signs | null) => {
    if (!signs && signsRef.current) stoppedAtRef.current = Date.now();
    signsRef.current = signs;
    const c = clientRef.current;
    if (c?.connected) c.publish(IOT_PREFIX + "signes", JSON.stringify(signs ?? NO_SIGNS));
  }, []);

  /** Partage la position du navigateur : le boîtier la met dans le SOS WhatsApp. */
  const sharePosition = useCallback(() => {
    if (!navigator.geolocation) {
      setPositionError("Géolocalisation non disponible dans ce navigateur");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (p) => {
        const pos = { lat: p.coords.latitude, lon: p.coords.longitude, precision: p.coords.accuracy };
        positionRef.current = pos;
        setPosition(pos);
        setPositionError(null);
      },
      (e) => setPositionError(e.message),
      { enableHighAccuracy: true, timeout: 10000 },
    );
  }, []);

  // Objet stable tant que rien ne change : la carte « Boîtier IoT » ne se redessine pas à chaque image.
  return useMemo(
    () => ({
      broker,
      brokerLocal,
      brokerError,
      sent,
      position,
      positionError,
      box,
      lastAck,
      log,
      latency,
      ping,
      publishLevel,
      publishSigns,
      sharePosition,
    }),
    [
      broker,
      brokerLocal,
      brokerError,
      sent,
      position,
      positionError,
      box,
      lastAck,
      log,
      latency,
      ping,
      publishLevel,
      publishSigns,
      sharePosition,
    ],
  );
}

export type Iot = ReturnType<typeof useIot>;
