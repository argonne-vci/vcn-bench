# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in VCN Bench, please report it
privately rather than opening a public issue.

Email **<MAINTAINER_EMAIL>** with:

- A description of the vulnerability and its potential impact.
- Steps to reproduce it (a minimal scenario file or request is ideal).
- Any suggested remediation, if you have one.

You should expect an acknowledgment within a few business days. We'll work
with you to confirm the issue, assess severity, and agree on a disclosure
timeline before any public announcement.

## Supported Versions

This project ships from a single rolling `main` branch; the latest tagged
release is the only version that receives security fixes.

## Scope

VCN Bench is a load-testing and validation tool that simulates clients
against a control system (CSMS) you point it at. Issues in scope include, for
example:

- Authentication or authorization bypass in the dashboard/API.
- Injection vulnerabilities (SQL, command, etc.).
- Secrets or credentials leaking into logs, telemetry, or exported artifacts.
- Vulnerabilities in how the tool parses untrusted scenario files or CSMS
  responses.

Out of scope: vulnerabilities in a CSMS or other third-party system you test
*against* — report those to that system's maintainers.
