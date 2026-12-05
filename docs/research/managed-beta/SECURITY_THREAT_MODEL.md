# Managed beta threat model

Treat tester-controlled commands as arbitrary guest code. A tester can
exhaust their assigned resources or read credentials available to their
guest service account. The operator controls the infrastructure and may
have privileged access to guest disks or memory. Disclose that access.

| Boundary | Required controls and acceptance |
| --- | --- |
| Guest to guest and maintainer | Independent disk, process and network boundaries. Guest A has access only to its assigned PWA, SSH and previews. Confirm denials in both directions using synthetic fixtures, including guest filesystem, SQLite, Codex and recovery state. |
| Guest to host | Prevent access to host files, metadata, private keys, rootful Docker and runtime sockets, administrative endpoints and cross-instance routes. Use a guest virtual network with narrowly scoped access and verify enforcement beyond the PWA. |
| HTTP identity | Bind Relay to loopback behind private Serve, enforce the one assigned owner, and verify trusted proxy handling and deny cases. Test preview and SSH authorization independently of the PWA. |
| Runtime and resource pressure | Treat guest root as permitted inside the assigned boundary. Run bounded synthetic memory, CPU, process, disk, descriptor and transfer pressure tests. Protect live work and reserved recovery space. Shared users, cgroups or ordinary containers alone are insufficient for this cohort. |
| Credentials and enrollment | Separate VM, SSH, age, Tailnet and Codex identities. Use trusted SSH host-key verification, scoped enrollment, revocable access and no shared Codex account. Keep credentials outside workspace and export roots. |
| Offboarding | Revoke network and SSH access, end the user's Codex login according to the offboarding policy, stop work, and handle explicitly retained recovery data before deletion. Confirm access is gone. |

The maintainer's deployment grants elevated container access. The pilot's
guest permissions need their own configuration and verification.

Isolation acceptance is pending. Only authorized disposable lab environments
are in scope for negative access and resource checks. [Release gates](BETA_RELEASE_GATES.md)
