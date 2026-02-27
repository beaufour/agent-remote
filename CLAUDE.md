# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Purpose

This repository explores different ways of running coding agents remotely. The goal is to test various cloud providers (Cloudflare, Modal, Google Cloud, etc.) as execution environments for agent workloads — comparing their developer experience, performance, cost, and suitability for running tools like Claude Code and opencode.

The related project [orca](https://github.com/beaufour/orca) runs agents primarily locally using Claude Code, with a recent addition for running opencode remotely.

## Repository Layout

This repo uses a **bare worktree git structure** (created via `/wt-init`). The bare repo lives at `../bare/` and worktrees are sibling directories at the repo root (`../`). Use `/wt-start` or `/wt-add` to create new worktrees for feature branches.
