// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import PermissionDesk from "../../../apps/console/components/admin/operation-permission/PermissionDesk.vue";
import { modeOf, patchFor, readDecision, type DeskAdapter, type Subject } from "../../../apps/console/components/admin/operation-permission/permission-desk";
import ScopeSelector from "../../../apps/console/components/ScopeSelector.vue";
import { defineComponent, h } from "vue";
import { describe, expect, it, vi } from "vitest";
import {
  provideOperationPermissionView,
  useOperationPermissionViewContext,
} from "../../../apps/console/composables/operationPermissionViewContext";

describe("operation permission view context behavior", () : any => {
  it("provides and reads the permissions view context", () : any => {
    const context: any = {
      isBusy: () => false,
      toolGrants: [{ id: "grant-a" }],
      toolScopes: [{ id: "scope-a" }],
    } as any;
    const observed: Record<string, unknown> = {};
    const Consumer: any = defineComponent({
      setup() : any {
        observed.context = useOperationPermissionViewContext();
        return () : any => h("span", "permissions consumer");
      },
    });
    const Host: any = defineComponent({
      setup() : any {
        provideOperationPermissionView(context);
        return () : any => h(Consumer);
      },
    });

    const wrapper: any = mount(Host);

    expect(wrapper.text()).toBe("permissions consumer");
    expect(observed.context).toBe(context);
  });

  it("throws an explicit error without a provider", () : any => {
    expect(() : any => useOperationPermissionViewContext()).toThrow("Operation Permission view context is not available");
  });
});

describe("permission scope selector", () => {
  it("filters by ID, preserves hidden selections and offers bulk actions only on entire groups", async () => {
    const ids = ["docs:read", "docs:write", "tasks:read", "tasks:write", "storage:read", "storage:write"];
    const selector = mount(ScopeSelector, {
      props: {
        scopes: ids.map(id => ({ id, label: id.replace(":", " "), description: "" })),
        modelValue: ["tasks:read"],
      },
    });
    const field = selector.get('input[type="search"]');
    expect(selector.findAll(".scope-group-toggle")).toHaveLength(3);
    await field.setValue("DOCS:write");
    expect(selector.findAll(".scope-chip")).toHaveLength(1);
    expect(selector.find(".scope-group-toggle").exists()).toBe(false);
    await selector.get(".scope-chip").trigger("click");
    expect(selector.emitted("update:modelValue")).toEqual([[["tasks:read", "docs:write"]]]);
    await field.setValue("no-match");
    expect(selector.findAll(".scope-chip")).toHaveLength(0);
    await field.trigger("keydown", { key: "Escape" });
    expect(selector.findAll(".scope-chip")).toHaveLength(ids.length);
    expect(selector.get('[aria-pressed="true"]').text()).toContain("tasks read");
    selector.unmount();
  });
});

describe("grant permission desk", () => {
  const base = { id:"read", name:"Read", service:"Records", scopes:["read"], set:"Records",
    fixed:false, rule:"inherit" } as const;
  const subject:Subject = {
    id:"one", name:"Records", grantName:"Reader", subtitle:"", revision:"t1", scopes:["read"],sets:["Records"],
    items:[{...base,scopes:["read"]},{...base,scopes:["read"],id:"protected",fixed:true},
      {...base,scopes:["read"],id:"locked",lock:"outOfScope"}]
  };
  const adapter:DeskAdapter = {save:vi.fn(),verify:vi.fn(),resolve:vi.fn()};
  it("does not present a grant override as an escape from a mandatory review or a limit", async () => {
    const wrapper=mount(PermissionDesk,{props:{subjects:[subject],reviews:[],locale:"en",adapter}});
    expect(wrapper.find('[data-tool="locked"] .mode select').exists()).toBe(false);
    expect(wrapper.find('[data-tool="protected"] option[value=ask]').exists()).toBe(false);
    expect(modeOf({...base,scopes:["read"],fixed:true},"inherit")).toBe("ask");
    const input=wrapper.get('[data-tool="read"] .mode select');
    await input.setValue("ask");
    expect(wrapper.find(".savebar").exists()).toBe(true);
    expect(adapter.save).not.toHaveBeenCalled();
    await wrapper.get(".savebar .quiet").trigger("click");
    expect(wrapper.find('.savebar').exists()).toBe(false);
    await wrapper.setProps({readonly:true});
    expect(wrapper.find(".mode select").exists()).toBe(false);
    wrapper.unmount();
  });
  it("preserves unrelated restrictions and omits the allowlist and private metadata", () => {
    const grant={id:"one",label:"Reader",enabled:true,scopes:["read"],toolAllow:["read","other"],toolDeny:["read","other"],
      metadata:{approvalToolIds:["elsewhere"],agentId:"A"},createdAt:"t0",updatedAt:"t1",lastUsedAt:"",tokenPrefix:"",hasToken:false};
    expect(patchFor(grant,subject,[{id:"read",rule:"ask"}])).toEqual({
      toolDeny:["other"],metadata:{approvalToolIds:["elsewhere","read"],permissionBaseVersion:"t1"}
    });
    expect(()=>patchFor(grant,subject,[{id:"locked",rule:"inherit"}])).toThrow();
    expect(()=>patchFor({...grant,updatedAt:"t2"},subject,[])).toThrow();
    expect(()=>readDecision({decision:{effect:"unknown"}})).toThrow();
    expect(readDecision({decision:{effect:"needsApproval"}}).mode).toBe("ask");
  });
});
