import { describe, expect, it } from "vitest";
import * as THREE from "three";
import type { ChatLoopState } from "../shared/types";
import {
  deriveCompanionActivity,
  formatCompanionActivityLabel,
} from "../src/three/companionActivity";
import {
  applyRigActivityProps,
  buildCompanionRig,
  COMPANION_ANIMATION_SETS,
  COMPANION_PRESETS,
  updateCompanionAnimation,
} from "../src/three/companionModels";

function makeChatState(
  overrides: Partial<Pick<ChatLoopState, "status" | "messages">>
): Pick<ChatLoopState, "status" | "messages"> {
  return {
    status: "idle",
    messages: [],
    ...overrides,
  };
}

describe("Companion Activity Derivation & Rigging", () => {
  it("maps active tool calls and loop states to the right companion activity", () => {
    expect(deriveCompanionActivity(makeChatState({ status: "idle" }))).toBe("idle");
    expect(deriveCompanionActivity(makeChatState({ status: "waiting_user" }))).toBe("waiting");

    expect(
      deriveCompanionActivity(
        makeChatState({
          status: "running",
          messages: [
            {
              id: "m1",
              role: "assistant",
              text: "",
              thinkingText: "Planning steps",
              streaming: true,
              timestamp: 1,
            },
          ],
        })
      )
    ).toBe("thinking");

    const cases: Array<[string, ReturnType<typeof deriveCompanionActivity>]> = [
      ["web_search", "searching"],
      ["tab_find", "searching"],
      ["memory_search", "searching"],
      ["tab_type", "typing"],
      ["tab_fill", "typing"],
      ["tab_click", "typing"],
      ["tab_run", "typing"],
      ["tab_evaluate", "typing"],
      ["local_files_write", "typing"],
      ["local_files_edit", "typing"],
      ["tab_read", "reading"],
      ["tab_read_markdown", "reading"],
      ["local_files_read", "reading"],
      ["tab_diff", "reading"],
      ["fetch_content", "reading"],
      ["tab_screenshot", "reading"],
    ];

    for (const [toolName, expectedActivity] of cases) {
      const actual = deriveCompanionActivity(
        makeChatState({
          status: "running",
          messages: [
            {
              id: `msg-${toolName}`,
              role: "assistant",
              text: "",
              streaming: true,
              timestamp: 1,
              toolCalls: [
                {
                  id: "tc-1",
                  name: toolName,
                  input: {},
                  status: "running",
                  startedAt: 1,
                },
              ],
            },
          ],
        })
      );
      expect(actual).toBe(expectedActivity);
    }

    expect(formatCompanionActivityLabel("searching")).toBe("Searching");
    expect(formatCompanionActivityLabel("typing")).toBe("Writing & Running");
    expect(formatCompanionActivityLabel("reading")).toBe("Reading Pages");
    expect(formatCompanionActivityLabel("thinking")).toBe("Thinking");
    expect(formatCompanionActivityLabel("waiting")).toBe("Needs Input");
    expect(formatCompanionActivityLabel("greet")).toBe("Greeting");
    expect(formatCompanionActivityLabel("celebrate")).toBe("Celebrating");
    expect(formatCompanionActivityLabel("idle")).toBe("Standby");
  });

  it("initializes every companion standing straight and steps all animation sets cleanly", () => {
    for (const preset of COMPANION_PRESETS) {
      for (const pose of ["full", "bust"] as const) {
        const built = buildCompanionRig(preset.id, "idle", pose);
        const { rig } = built;

        // Initially standing straight with no active prop clutter
        expect(rig.leftLegPivot.rotation.x).toBe(0);
        expect(rig.rightLegPivot.rotation.x).toBe(0);
        expect(rig.keyboardGroup.visible).toBe(false);
        expect(rig.bookGroup.visible).toBe(false);
        expect(rig.magGroup.visible).toBe(false);
        expect(rig.ideaSparkle.visible).toBe(false);

        for (const anim of COMPANION_ANIMATION_SETS) {
          applyRigActivityProps(rig, anim.id);
          updateCompanionAnimation(rig, 2.2, 0.016, 0.2, -0.1, 0, 0, true, false);
        }

        applyRigActivityProps(rig, "searching");
        expect(rig.magGroup.visible).toBe(true);
        expect(rig.keyboardGroup.visible).toBe(false);
        expect(rig.bookGroup.visible).toBe(false);
        expect(rig.ideaSparkle.visible).toBe(false);

        applyRigActivityProps(rig, "typing");
        expect(rig.keyboardGroup.visible).toBe(true);
        expect(rig.magGroup.visible).toBe(false);

        applyRigActivityProps(rig, "reading");
        expect(rig.bookGroup.visible).toBe(true);
        expect(rig.keyboardGroup.visible).toBe(false);

        applyRigActivityProps(rig, "thinking");
        expect(rig.ideaSparkle.visible).toBe(true);
        expect(rig.bookGroup.visible).toBe(false);

        applyRigActivityProps(rig, "celebrate");
        expect(rig.ideaSparkle.visible).toBe(true);
        updateCompanionAnimation(rig, 4.1, 0.016, 0, 0, 0, 0, false, false);

        applyRigActivityProps(rig, "waiting");
        updateCompanionAnimation(rig, 5.4, 0.016, 0, 0, 0, 0, false, false);

        built.dispose();
      }
    }
  });

  it("animates searching, reading, typing, greet, and celebrate with accurate 3D kinematics even when reducedMotion is true", () => {
    const step = (
      rig: ReturnType<typeof buildCompanionRig>["rig"],
      t: number,
      reduced = false
    ) => {
      for (let i = 0; i < 35; i++) {
        updateCompanionAnimation(rig, t, 0.04, 0, 0, 0, 0, false, reduced);
      }
      rig.root.updateMatrixWorld(true);
    };

    // 1. Searching: glass sits clear in front of the left eye (+X) and sweeps with the head
    const sBuilt = buildCompanionRig("mira", "searching", "full");
    step(sBuilt.rig, 0.0, true);
    const rightRing = new THREE.Vector3(0, 0.28, 0).applyMatrix4(sBuilt.rig.magGroup.matrixWorld);
    const rightHeadY = sBuilt.rig.headGroup.rotation.y;
    step(sBuilt.rig, 0.85, true);
    const centerRing = new THREE.Vector3(0, 0.28, 0).applyMatrix4(sBuilt.rig.magGroup.matrixWorld);
    const leftEyePos = new THREE.Vector3(0.195, -0.035, 0.455).applyMatrix4(sBuilt.rig.headGroup.matrixWorld);
    step(sBuilt.rig, 1.7, true);
    const leftRing = new THREE.Vector3(0, 0.28, 0).applyMatrix4(sBuilt.rig.magGroup.matrixWorld);
    const leftHeadY = sBuilt.rig.headGroup.rotation.y;
    expect(rightRing.y).toBeGreaterThan(0.35);
    expect(rightRing.z).toBeGreaterThan(0.6);
    expect(leftRing.y).toBeGreaterThan(0.35);
    expect(leftRing.z).toBeGreaterThan(0.6);
    expect(Math.abs(centerRing.x - leftEyePos.x)).toBeLessThan(0.08);
    expect(centerRing.z).toBeGreaterThan(leftEyePos.z + 0.18);
    expect(rightRing.x - leftRing.x).toBeGreaterThan(0.2);
    expect(rightHeadY).toBeGreaterThan(0.25);
    expect(leftHeadY).toBeLessThan(-0.25);
    sBuilt.dispose();

    // 2. Reading: hands clasp book, head pitches down, page flips & head follows turn direction
    const rBuilt = buildCompanionRig("orin", "reading", "full");
    step(rBuilt.rig, 0.4, false);
    const leftHand = new THREE.Vector3(0, -0.39, 0).applyMatrix4(rBuilt.rig.leftArmPivot.matrixWorld);
    const bookCenter = new THREE.Vector3(0, 0, 0).applyMatrix4(rBuilt.rig.bookGroup.matrixWorld);
    expect(rBuilt.rig.headGroup.rotation.x).toBeGreaterThan(0.3);
    expect(Math.abs(leftHand.y - bookCenter.y)).toBeLessThan(0.08);
    expect(Math.abs(leftHand.z - bookCenter.z)).toBeLessThan(0.08);

    step(rBuilt.rig, 1.96, false);
    const preTurnPageZ = rBuilt.rig.turningPagePivot.rotation.z;
    const preTurnHeadY = rBuilt.rig.headGroup.rotation.y;
    step(rBuilt.rig, 2.38, false);
    const midTurnRightHand = new THREE.Vector3(0, -0.39, 0).applyMatrix4(rBuilt.rig.rightArmPivot.matrixWorld);
    expect(rBuilt.rig.turningPagePivot.rotation.z).toBeGreaterThan(preTurnPageZ + 0.5);
    expect(midTurnRightHand.y).toBeGreaterThan(bookCenter.y + 0.1);
    step(rBuilt.rig, 2.85, false);
    expect(rBuilt.rig.turningPagePivot.rotation.z).toBeGreaterThan(2.5);
    expect(rBuilt.rig.headGroup.rotation.y).toBeLessThan(preTurnHeadY - 0.35);
    rBuilt.dispose();

    // 3. Typing: hands reach keyboard & oscillate dynamically during bursts
    const tBuilt = buildCompanionRig("typist", "typing", "full");
    step(tBuilt.rig, 0.25, false);
    const handA = new THREE.Vector3(0, -0.39, 0).applyMatrix4(tBuilt.rig.leftArmPivot.matrixWorld);
    step(tBuilt.rig, 0.42, false);
    const handB = new THREE.Vector3(0, -0.39, 0).applyMatrix4(tBuilt.rig.leftArmPivot.matrixWorld);
    expect(Math.abs(handA.y - handB.y)).toBeGreaterThan(0.03);
    tBuilt.dispose();

    // 4. Greet & Celebrate: arms raised & animate smoothly across variants
    const gBuilt = buildCompanionRig("koda", "greet", "full");
    step(gBuilt.rig, 0.3, false);
    const greetZ1 = gBuilt.rig.rightArmPivot.rotation.z;
    expect(greetZ1).toBeGreaterThan(1.5);
    step(gBuilt.rig, 0.55, false);
    expect(Math.abs(gBuilt.rig.rightArmPivot.rotation.z - greetZ1)).toBeGreaterThan(0.15);
    gBuilt.dispose();

    const cBuilt = buildCompanionRig("sit", "celebrate", "full");
    step(cBuilt.rig, 0.25, false);
    expect(cBuilt.rig.leftArmPivot.rotation.z).toBeLessThan(-2.0);
    expect(cBuilt.rig.rightArmPivot.rotation.z).toBeGreaterThan(2.0);
    expect(cBuilt.rig.bodyGroup.position.y).toBeGreaterThan(0.02);
    cBuilt.dispose();
  });
});
