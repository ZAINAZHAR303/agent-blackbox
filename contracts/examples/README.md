# Example data

- `session.example.jsonl`: a 6-record incident session (genesis → `ls` → `rm -rf ./data` → end).
  **Hashes and signatures are placeholders.** The structure is real, so Role D can build the
  UI and Role C the replay walker against it today. Role B will replace it with a real signed
  fixture once `chain/` can sign.
- `rules.example.yaml`: one approved rule from the incident and one draft rule.
