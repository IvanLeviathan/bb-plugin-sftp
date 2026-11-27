import { test } from "node:test";
import assert from "node:assert/strict";
import { CLI_COMMANDS,resolveCliCommand,capabilityInvocation,cliHelp } from "../src/cli-commands.ts";

test("ls, list, remote_list and the native tool spelling resolve to one CLI command",()=>{
  for(const name of ["ls","list","remote_list","sftp_list"])assert.equal(resolveCliCommand(name).name,"ls");
  for(const command of CLI_COMMANDS){
    assert.equal(resolveCliCommand(command.name),command);
    if(command.rpc)assert.equal(resolveCliCommand(command.rpc),command);
    if(command.agent)assert.equal(resolveCliCommand(command.agent),command);
  }
  assert.equal(resolveCliCommand("not-a-command"),undefined);
});

test("method discovery separates RPC, native tool and exact CLI usage",()=>{
  const listing=capabilityInvocation("remote_list (sftp_list)");
  assert.equal(listing.rpcMethod,"remote_list");
  assert.equal(listing.agentTool,"sftp_list");
  assert.equal(listing.cli,"bb plugin run sftp ls");
  assert.match(listing.usage,/\[remote-path\]/);
  const editor=capabilityInvocation("file_save");
  assert.equal(editor.cli,null);
  assert.match(editor.usage,/bb plugin rpc call sftp file_save --input-file/);
  assert.match(cliHelp(resolveCliCommand("remote_list")),/Relative remote paths start at remotePath/);
});
