"""Telegram bildirişlərinin etibarlı göndərilməsi (bütün botlarda eyni fayl).

- Hər uğursuzluğun səbəbi loga yazılır (token/chat yoxdur, Telegram-ın rədd cavabı, şəbəkə xətası).
- Bağlantı qurulmayanda, 429 və 5xx olanda max_san bitənə qədər təkrar cəhd edilir.
- Mesaj göndərilib, amma cavab gəlməyibsə TƏKRAR EDİLMİR: çox güman çatıb, ikinci dəfə getməsin.
- Telegram düymələri və ya HTML-i qəbul etməsə, mesaj sadə mətn kimi göndərilir (link mətnə yazılır).
- Birinci token/chat işləməsə, ehtiyat cüt yoxlanılır.
"""
import html
import json
import re
import time
import urllib.error
import urllib.request

API = "https://api.telegram.org"


def link_chat_id(path):
    """Dashboard-dakı 'Telegram qoş' düyməsinin yazdığı chatId."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            return str(json.load(f).get("chatId") or "").strip()
    except Exception:
        return ""


def _post(token, payload, timeout):
    """(status, cavab) qaytarır; 0 = bağlantı qurulmadı (getməyib), -1 = göndərildi, cavab gəlmədi."""
    req = urllib.request.Request(
        f"{API}/bot{token}/sendMessage",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8"))
        except Exception:
            return e.code, {"description": str(e)}
    except urllib.error.URLError as e:
        return 0, {"description": f"bağlantı xətası: {e.reason}"}
    except Exception as e:
        return -1, {"description": f"{type(e).__name__}: {e}"}


def _sade(payload):
    """HTML və düymələr olmadan eyni mesaj; düymələrdəki linklər mətnin sonuna yazılır."""
    text = html.unescape(re.sub(r"</?(?:b|i|u|s|code|pre)>", "", payload["text"]))
    for row in (payload.get("reply_markup") or {}).get("inline_keyboard", []):
        for btn in row:
            if btn.get("url"):
                text += f"\n\n{btn['text']}:\n{btn['url']}"
    return {"chat_id": payload["chat_id"], "text": text[:4096]}


def gonder(text, cutler, reply_markup=None, html_rejimi=True, max_san=20):
    """cutler: [(token, chat_id), ...] — sıra ilə yoxlanılır. Uğurda Telegram cavabını, yoxsa None qaytarır."""
    aktiv = []
    for token, chat in cutler:
        cut = (str(token or "").strip(), str(chat or "").strip())
        if all(cut) and cut not in aktiv:
            aktiv.append(cut)
    if not aktiv:
        print("❌ [TELEGRAM] Bildiriş GETMƏDİ: token və ya chatId yoxdur. Dashboard > Ayarlar-dan Telegram-ı qoşun.")
        return None

    son = time.monotonic() + max_san
    fasile = 2
    while aktiv:
        gozle = fasile
        for cut in list(aktiv):
            token, chat = cut
            payload = {"chat_id": chat, "text": text}
            if html_rejimi:
                payload["parse_mode"] = "HTML"
            if reply_markup:
                payload["reply_markup"] = reply_markup
            timeout = max(5, min(60, son - time.monotonic()))
            status, cavab = _post(token, payload, timeout)
            if status == 400:
                print(f"⚠️ [TELEGRAM] Mesaj qəbul edilmədi ({cavab.get('description')}). Sadə mətnlə göndərilir...")
                status, cavab = _post(token, _sade(payload), timeout)
            if status == 200 and cavab.get("ok"):
                print("📱 [TELEGRAM] Bildiriş çatdırıldı.")
                return cavab
            if status == -1:
                print(f"⚠️ [TELEGRAM] Mesaj göndərildi, amma cavab gəlmədi ({cavab.get('description')}). "
                      f"Təkrar olmasın deyə yenidən göndərilmir.")
                return None
            print(f"⚠️ [TELEGRAM] Göndərilmədi (kod {status}): {cavab.get('description')}")
            if status in (400, 401, 403, 404):
                aktiv.remove(cut)  # token/chat səhvdir — təkrar cəhd kömək etmir
            elif status == 429:
                gozle = max(gozle, int((cavab.get("parameters") or {}).get("retry_after", 0)))
        if not aktiv or time.monotonic() + gozle >= son:
            break
        time.sleep(gozle)
        fasile = min(fasile * 2, 20)
    print("❌ [TELEGRAM] Bildiriş GETMƏDİ. Mətn:\n" + _sade({"chat_id": "", "text": text, "reply_markup": reply_markup})["text"])
    return None
