'use strict';

const crypto = require('crypto');

function unwrapMessage(message = {}) {
  if (!message || typeof message !== 'object') return {};
  if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
  if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
  if (message.documentWithCaptionMessage?.message) return unwrapMessage(message.documentWithCaptionMessage.message);
  return message;
}

function getContextInfo(msg) {
  const m = unwrapMessage(msg?.message);
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    {}
  );
}

function jidTag(jid = '') {
  return String(jid).split('@')[0].split(':')[0];
}

function samePerson(a, b) {
  if (a.jid && b.jid) return jidTag(a.jid) === jidTag(b.jid);
  return a.key === b.key;
}

function buildBar(percent) {
  const filled = Math.round(percent / 10);
  const empty = 10 - filled;
  const heart = percent >= 80 ? '❤️‍🔥' : percent >= 50 ? '❤️' : percent >= 25 ? '🧡' : '💔';
  return `${heart} [${'█'.repeat(filled)}${'░'.repeat(empty)}] *${percent}%*`;
}

function seededNumber(seedStr, min, max) {
  const hash = crypto.createHash('sha256').update(seedStr).digest();
  const val = hash.readUInt32BE(0);
  return min + (val % (max - min + 1));
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function getVerdict(percent) {
  if (percent <= 15) {
    return {
      title: '☢️ Peligro Biológico',
      msg: 'Ni el destino ni un amarre los salva. Mejor quédense como desconocidos antes de que haya heridos.'
    };
  }
  if (percent <= 35) {
    return {
      title: '🧊 Friendzone Congelada',
      msg: 'Hay más química entre el agua y el aceite. Sirven para pasarse memes, pero hasta ahí.'
    };
  }
  if (percent <= 55) {
    return {
      title: '⚡ Relación de Alto Voltaje',
      msg: 'Un día se adoran y al siguiente se bloquean. Si le ponen ganas puede funcionar, pero habrá drama.'
    };
  }
  if (percent <= 75) {
    return {
      title: '✨ Buena Conexión',
      msg: 'Se nota el interés y se complementan bien. Solo falta que uno de los dos se anime a dar el primer paso.'
    };
  }
  if (percent <= 90) {
    return {
      title: '🔥 Pareja Explosiva',
      msg: 'Hay demasiada química aquí. Si todavía no son algo oficial, están perdiendo el tiempo.'
    };
  }
  return {
    title: '💍 Almas Gemelas',
    msg: 'Compatibilidad casi perfecta. Vayan reservando el salón y eligiendo la lista de invitados.'
  };
}

function buildShipName(nameA, nameB) {
  const cleanA = nameA.replace(/[^a-zA-ZáéíóúÁÉÍÓÚñÑ]/g, '');
  const cleanB = nameB.replace(/[^a-zA-ZáéíóúÁÉÍÓÚñÑ]/g, '');
  if (cleanA.length < 2 || cleanB.length < 2) return null;
  const partA = cleanA.slice(0, Math.ceil(cleanA.length / 2));
  const partB = cleanB.slice(Math.floor(cleanB.length / 2));
  const combined = (partA + partB).toLowerCase();
  return combined.charAt(0).toUpperCase() + combined.slice(1);
}

function parseFreeNames(rawText = '') {
  const cleaned = rawText
    .replace(/@\d+/g, '')
    .replace(/\b(nuevo|new|force)\b/gi, '')
    .trim();
  if (!cleaned) return [];

  const split = cleaned.split(/\s+(?:y|&|\+|x|con)\s+|\s*[+/|]\s*/i).map(s => s.trim()).filter(Boolean);
  if (split.length >= 2) return [split[0], split[1]];
  return [cleaned];
}

module.exports = {
  name: 'amor',
  aliases: ['love', 'compatibilidad', 'medidoramor', 'match', 'lovemeter'],
  category: 'diversión',
  desc: 'Mide el nivel de amor y compatibilidad entre dos personas o nombres',

  execute: async ({ sock, msg, remoteJid, sender, botJid, pushName, args, fromGroup, participants, reply }) => {
    try {
      const ctx = getContextInfo(msg);
      const mentioned = Array.isArray(ctx.mentionedJid) ? [...new Set(ctx.mentionedJid.filter(Boolean))] : [];
      const quotedParticipant = ctx.quotedMessage && ctx.participant ? ctx.participant : null;

      const lowerArgs = (args || []).map(a => a.toLowerCase());
      const forceNew = lowerArgs.includes('nuevo') || lowerArgs.includes('new');
      const isRandom = ['random', 'aleatorio', 'azar', 'suerte'].includes(lowerArgs[0]);

      const rawText = (args || []).join(' ').trim();

      let personA = null;
      let personB = null;

      // 1. Modo aleatorio dentro del grupo (.amor random)
      if (isRandom) {
        if (!fromGroup) {
          return reply('❌ El modo *.amor random* solo funciona dentro de grupos.');
        }

        let members = Array.isArray(participants) && participants.length ? participants : [];
        if (!members.length) {
          const meta = sock.getCachedGroupMetadata
            ? await sock.getCachedGroupMetadata(remoteJid)
            : await sock.groupMetadata(remoteJid);
          members = meta?.participants || [];
        }

        const myTag = jidTag(sender);
        const botTag = jidTag(botJid || sock.user?.id || '');
        const pool = members
          .map(p => p.id)
          .filter(id => id && jidTag(id) !== myTag && jidTag(id) !== botTag);

        if (!pool.length) {
          return reply('❌ No hay suficientes participantes en el grupo para emparejar.');
        }

        const picked = pool[Math.floor(Math.random() * pool.length)];
        personA = { label: `@${myTag}`, jid: sender, key: myTag, isText: false };
        personB = { label: `@${jidTag(picked)}`, jid: picked, key: jidTag(picked), isText: false };
      } else {
        // 2. Dos personas etiquetadas (.amor @A @B)
        if (mentioned.length >= 2) {
          personA = { label: `@${jidTag(mentioned[0])}`, jid: mentioned[0], key: jidTag(mentioned[0]), isText: false };
          personB = { label: `@${jidTag(mentioned[1])}`, jid: mentioned[1], key: jidTag(mentioned[1]), isText: false };
        }
        // 3. Una persona etiquetada + mensaje citado (.amor @B respondiendo a A)
        else if (mentioned.length === 1 && quotedParticipant && jidTag(quotedParticipant) !== jidTag(mentioned[0])) {
          personA = { label: `@${jidTag(quotedParticipant)}`, jid: quotedParticipant, key: jidTag(quotedParticipant), isText: false };
          personB = { label: `@${jidTag(mentioned[0])}`, jid: mentioned[0], key: jidTag(mentioned[0]), isText: false };
        }
        // 4. Una persona etiquetada (tú + etiquetado)
        else if (mentioned.length === 1) {
          personA = { label: `@${jidTag(sender)}`, jid: sender, key: jidTag(sender), isText: false };
          personB = { label: `@${jidTag(mentioned[0])}`, jid: mentioned[0], key: jidTag(mentioned[0]), isText: false };
        }
        // 5. Respondiendo a alguien sin argumentos extra (tú + citado)
        else if (quotedParticipant && !parseFreeNames(rawText).length) {
          personA = { label: `@${jidTag(sender)}`, jid: sender, key: jidTag(sender), isText: false };
          personB = { label: `@${jidTag(quotedParticipant)}`, jid: quotedParticipant, key: jidTag(quotedParticipant), isText: false };
        }
        // 6. Nombres escritos manualmente (.amor Juan y María / .amor María)
        else {
          const names = parseFreeNames(rawText);
          if (names.length >= 2) {
            personA = { label: `*${names[0]}*`, jid: null, key: names[0].toLowerCase(), isText: true, rawName: names[0] };
            personB = { label: `*${names[1]}*`, jid: null, key: names[1].toLowerCase(), isText: true, rawName: names[1] };
          } else if (names.length === 1) {
            const myName = pushName || `@${jidTag(sender)}`;
            personA = { label: `@${jidTag(sender)}`, jid: sender, key: jidTag(sender), isText: false, rawName: myName };
            personB = { label: `*${names[0]}*`, jid: null, key: names[0].toLowerCase(), isText: true, rawName: names[0] };
          }
        }
      }

      if (!personA || !personB) {
        return reply(
          `💘 *MEDIDOR DE AMOR Y COMPATIBILIDAD* 💘\n\n` +
          `Usa cualquiera de estas formas:\n` +
          `▪️ *.amor @persona* _(tú + alguien)_\n` +
          `▪️ *.amor @persona1 @persona2* _(dos del grupo)_\n` +
          `▪️ Responde a un mensaje con *.amor*\n` +
          `▪️ *.amor Juan y María* _(con nombres)_\n` +
          `▪️ *.amor random* _(alguien al azar del grupo)_\n\n` +
          `💡 _Agrega *nuevo* al final si quieres recalcular hoy._`
        );
      }

      const mentions = [personA.jid, personB.jid].filter(Boolean);

      // Easter egg: si se mide consigo mismo
      if (samePerson(personA, personB)) {
        const selfMsg =
          `💘 *MEDIDOR DE AMOR PROPIO* 💘\n\n` +
          `👤 ${personA.label}\n` +
          `❤️‍🔥 [██████████] *100%*\n\n` +
          `🪞 *Veredicto:* Amor propio nivel dios.\n` +
          `_Nadie te va a querer, cuidar ni consentir mejor que tú mismo._ ✨`;

        return sock.sendMessage(remoteJid, { text: selfMsg, mentions }, { quoted: msg });
      }

      // Semilla diaria (mismo par = mismo resultado todo el día; .amor ... nuevo genera otro)
      const pairKey = [personA.key, personB.key].sort().join('::');
      const todayKey = new Date().toISOString().slice(0, 10);
      const baseSeed = forceNew || isRandom
        ? `${pairKey}::${Date.now()}::${Math.random()}`
        : `${pairKey}::${todayKey}`;

      const percent = seededNumber(`${baseSeed}:total`, 1, 100);
      const chemistry = clamp(percent + seededNumber(`${baseSeed}:chem`, -14, 14), 1, 100);
      const trust = clamp(percent + seededNumber(`${baseSeed}:trust`, -18, 16), 1, 100);
      const future = clamp(percent + seededNumber(`${baseSeed}:fut`, -15, 15), 1, 100);
      const toxicity = clamp((100 - Math.round(trust * 0.7)) + seededNumber(`${baseSeed}:tox`, -12, 15), 5, 99);

      const verdict = getVerdict(percent);
      const shipName = (personA.rawName && personB.rawName)
        ? buildShipName(personA.rawName, personB.rawName)
        : null;

      let text = `💘 *MEDIDOR DE AMOR Y COMPATIBILIDAD* 💘\n`;
      text += `━━━━━━━━━━━━━━━━━━━\n`;
      text += `💞 ${personA.label}  ❤️  ${personB.label}\n`;
      if (shipName) text += `🏷️ *Nombre de pareja:* ${shipName}\n`;
      text += `\n${buildBar(percent)}\n\n`;
      text += `📊 *Desglose:*\n`;
      text += `• 🔥 Química: *${chemistry}%*\n`;
      text += `• 💬 Confianza: *${trust}%*\n`;
      text += `• 😈 Celos / Toxicidad: *${toxicity}%*\n`;
      text += `• 💍 Futuro juntos: *${future}%*\n\n`;
      text += `🏆 *Veredicto:* ${verdict.title}\n`;
      text += `_${verdict.msg}_`;

      await sock.sendMessage(remoteJid, { text, mentions }, { quoted: msg });

    } catch (err) {
      console.log('❌ Error en amor.js:', err?.message || err);
      return reply('❌ Ocurrió un error al calcular la compatibilidad.');
    }
  }
};
