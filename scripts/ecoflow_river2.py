#!/usr/bin/env python3
"""Read or switch RIVER 2 AC output through EcoFlow's account MQTT API."""

import base64
import hashlib
import hmac
import json
import random
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    import paho.mqtt.client as mqtt
except ImportError:
    print(json.dumps({"status": "mqtt_library_missing"}))
    sys.exit(0)


def request_json(url, method="GET", headers=None, body=None):
    request = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return json.loads(response.read())
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
        raise RuntimeError("upstream_unavailable") from None


def public_devices(host, access, secret):
    nonce = str(random.randint(100000, 999999))
    timestamp = str(int(time.time() * 1000))
    payload = f"accessKey={access}&nonce={nonce}&timestamp={timestamp}"
    signature = hmac.new(secret.encode(), payload.encode(), hashlib.sha256).hexdigest()
    headers = {"accessKey": access, "nonce": nonce, "timestamp": timestamp, "sign": signature}
    response = request_json(f"https://{host}/iot-open/sign/device/list", headers=headers)
    if str(response.get("code")) != "0":
        raise RuntimeError("public_api_rejected")
    return response.get("data") or []


def account_credentials(host, email, password):
    login = request_json(
        f"https://{host}/auth/login",
        method="POST",
        headers={"lang": "en_US", "Content-Type": "application/json"},
        body=json.dumps({
            "email": email,
            "password": base64.b64encode(password.encode()).decode(),
            "scene": "IOT_APP",
            "userType": "ECOFLOW",
        }).encode(),
    )
    if str(login.get("code")) != "0" or not login.get("data", {}).get("token"):
        raise RuntimeError("account_login_rejected")
    data = login["data"]
    user_id = str(data["user"]["userId"])
    cert = request_json(
        f"https://{host}/iot-auth/app/certification",
        headers={
            "lang": "en_US",
            "Authorization": f"Bearer {data['token']}",
            "Content-Type": "application/json",
        },
        body=urllib.parse.urlencode({"userId": user_id}).encode(),
    )
    if str(cert.get("code")) != "0":
        raise RuntimeError("mqtt_credentials_unavailable")
    return user_id, cert["data"]


def ac_state(quotas):
    for key in ("mppt.cfgAcEnabled", "inv.cfgAcEnabled"):
        if key in quotas:
            value = quotas[key]
            if isinstance(value, str) and value.isdigit():
                value = int(value)
            if isinstance(value, (int, bool)):
                return bool(value)
    return None


def operate(host, cert, user_id, serial, desired):
    prefix = f"/app/{user_id}/{serial}/thing/property"
    topics = {
        "data": f"/app/device/property/{serial}",
        "get_reply": f"{prefix}/get_reply",
        "set_reply": f"{prefix}/set_reply",
    }
    state = {"connected": False, "ac": None, "messages": 0}
    client_id = f"ANDROID_{random.getrandbits(64):016X}_{user_id}"
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=client_id, protocol=mqtt.MQTTv311)
    client.username_pw_set(cert["certificateAccount"], cert["certificatePassword"])
    client.tls_set(cert_reqs=ssl.CERT_REQUIRED)
    client.tls_insecure_set(False)

    def on_connect(client, userdata, flags, reason_code, properties):
        if reason_code == 0:
            state["connected"] = True
            for topic in topics.values():
                client.subscribe(topic, qos=1)

    def on_message(client, userdata, message):
        try:
            packet = json.loads(message.payload)
            if packet.get("operateType") == "latestQuotas":
                data = packet.get("data", {})
                if int(data.get("online", 0)) == 1:
                    state["ac"] = ac_state(data.get("quotaMap", {}))
            elif message.topic == topics["data"]:
                state["ac"] = ac_state(packet.get("params", packet))
            state["messages"] += 1
        except (ValueError, TypeError, json.JSONDecodeError):
            return

    client.on_connect = on_connect
    client.on_message = on_message
    try:
        client.connect(cert["url"], int(cert["port"]), keepalive=30)
        client.loop_start()
        deadline = time.monotonic() + 20
        while not state["connected"] and time.monotonic() < deadline:
            time.sleep(0.1)
        if not state["connected"]:
            raise RuntimeError("mqtt_connect_failed")

        def publish_get():
            client.publish(f"{prefix}/get", json.dumps({
                "from": "HomeAssistant",
                "id": str(999900000 + random.randint(10000, 99999)),
                "version": "1.0",
                "version": "1.1",
                "moduleType": 0,
                "operateType": "latestQuotas",
                "params": {},
            }), qos=1)

        publish_get()
        deadline = time.monotonic() + 12
        while state["ac"] is None and time.monotonic() < deadline:
            time.sleep(0.1)
        if state["ac"] is None:
            raise RuntimeError("ac_state_unavailable")
        if desired is not None and state["ac"] != desired:
            state["ac"] = None
            client.publish(f"{prefix}/set", json.dumps({
                "from": "HomeAssistant",
                "id": str(999900000 + random.randint(10000, 99999)),
                "version": "1.0",
                "moduleType": 5,
                "operateType": "acOutCfg",
                "params": {
                    "enabled": 1 if desired else 0,
                    "out_voltage": -1,
                    "out_freq": 255,
                    "xboost": 255,
                },
            }), qos=1)
            deadline = time.monotonic() + 30
            last_request = time.monotonic()
            while time.monotonic() < deadline:
                if state["ac"] == desired:
                    break
                if time.monotonic() - last_request >= 4:
                    publish_get()
                    last_request = time.monotonic()
                time.sleep(0.1)
            if state["ac"] != desired:
                raise RuntimeError("control_unconfirmed")
        return state["ac"]
    finally:
        client.disconnect()
        client.loop_stop()


def main():
    try:
        config = json.load(sys.stdin)
        action = config["action"]
        if action not in ("status", "turnOn", "turnOff"):
            raise RuntimeError("invalid_action")
        region = config.get("region") or "global"
        if region not in ("global", "eu"):
            raise RuntimeError("invalid_region")
        host = "api-e.ecoflow.com" if region == "eu" else "api.ecoflow.com"
        devices = public_devices(host, config["accessKey"], config["secretKey"])
        target_name = config.get("deviceName")
        if target_name:
            target = next(
                (d for d in devices if d.get("deviceName") == target_name), None
            )
        else:
            matches = [
                d
                for d in devices
                if "river 2" in str(d.get("productName", "")).lower()
            ]
            target = matches[0] if len(matches) == 1 else None
            if target:
                target_name = target.get("deviceName") or target.get("productName")
        if not target:
            raise RuntimeError("river2_not_found")
        if int(target.get("online", 0)) != 1:
            raise RuntimeError("river2_offline")
        user_id, cert = account_credentials(host, config["email"], config["password"])
        desired = None if action == "status" else action == "turnOn"
        enabled = operate(host, cert, user_id, target["sn"], desired)
        print(json.dumps({"status": "ready", "device": target_name, "acEnabled": enabled}))
    except RuntimeError as error:
        print(json.dumps({"status": str(error)}))
    except (KeyError, TypeError, ValueError):
        print(json.dumps({"status": "invalid_response"}))


if __name__ == "__main__":
    main()
