# ntsh (Python)

Zero-knowledge client SDK for the [ntsh](https://ntsh.fyi) personal AI agent
memory API. Payloads are validated and encrypted locally; the server only
stores ciphertext.

```sh
pip install .
```

```python
from ntsh import Client, Keyring

client, account = Client.register(on_keyring_change=lambda s: Keyring.from_state(s).save("ntsh.keyring.json"))
client = Client(Keyring.load("ntsh.keyring.json"))

contact = client.contacts.create({"first_name": "Grace", "relationship": ["colleague"]})
for message in client.inbox.poll():
    print(message["payload"]["message"])
```

See the [repository README](../README.md) for concepts and the full API.
