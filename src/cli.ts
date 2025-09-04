#!/usr/bin/env node
import inquirer from 'inquirer'
import { execa } from 'execa'
import chalk from 'chalk'
import { z } from 'zod'

type Device = {
  name: string
  udid: string
  state: string
  runtime?: string
}

type DeviceType = {
  name: string
  identifier: string
}

const DEVICE_LINE_REGEX =
  /\s*([^()]+)\s*\(([-A-F0-9]{36})\)\s*\((Booted|Shutdown|Creating|Booting|Shutting Down|Pairing|Unknown)\)/i

async function runSimctl(args: string[]): Promise<string> {
  const { stdout } = await execa('xcrun', ['simctl', ...args])
  return stdout
}

async function getRuntimesMap(): Promise<Record<string, string>> {
  try {
    const jsonText = await runSimctl(['list', 'runtimes', '--json'])
    const parsed = JSON.parse(jsonText) as {
      runtimes?: Array<{ identifier?: string; name?: string }>
    }
    const map: Record<string, string> = {}
    for (const rt of parsed.runtimes ?? []) {
      if (rt?.identifier && rt?.name) map[rt.identifier] = rt.name
    }
    return map
  } catch {
    return {}
  }
}

function prettyRuntimeFromIdentifier(runtimeIdentifier: string): string {
  const tail = runtimeIdentifier.split('.').pop() ?? runtimeIdentifier
  const m = tail.match(/^([A-Za-z]+)-(\d+)-(\d+)/)
  if (m) return `${m[1]} ${m[2]}.${m[3]}`
  return tail.replace(/-/g, ' ')
}

async function getDeviceTypes(): Promise<DeviceType[]> {
  try {
    const jsonText = await runSimctl(['list', 'devicetypes', '--json'])
    const parsed = JSON.parse(jsonText) as {
      devicetypes?: Array<{ name?: string; identifier?: string }>
    }
    const list: DeviceType[] = []
    for (const dt of parsed.devicetypes ?? []) {
      if (dt?.identifier && dt?.name) list.push({ name: dt.name, identifier: dt.identifier })
    }
    return list
  } catch {
    return []
  }
}

function parseDevicesList(raw: string): Device[] {
  const lines = raw.split('\n')
  const devices: Device[] = []
  let currentRuntime: string | undefined

  for (const line of lines) {
    const dashHeader = line.match(/^--\s*(.+?)\s*--$/)
    if (dashHeader) {
      currentRuntime = dashHeader[1]
      continue
    }
    const eqHeader = line.match(/^==\s*(.+?)\s*==$/)
    if (eqHeader) {
      const header = eqHeader[1]
      if (/^(iOS|tvOS|watchOS|visionOS)/i.test(header)) {
        currentRuntime = header
      } else {
        currentRuntime = undefined
      }
      continue
    }
    const m = line.match(DEVICE_LINE_REGEX)
    if (m) {
      const [, name, udid, state] = m
      devices.push({ name: name.trim(), udid, state, runtime: currentRuntime })
    }
  }
  return devices
}

async function listDevicesViaJson(): Promise<Device[] | null> {
  try {
    const [runtimesMap, devicesJson] = await Promise.all([getRuntimesMap(), runSimctl(['list', 'devices', '--json'])])
    const parsed = JSON.parse(devicesJson) as {
      devices?: Record<string, Array<{ name: string; udid: string; state?: string }>>
    }
    if (!parsed.devices) return null
    const result: Device[] = []
    for (const [runtimeId, arr] of Object.entries(parsed.devices)) {
      if (!Array.isArray(arr)) continue
      const runtimeName = runtimesMap[runtimeId] ?? prettyRuntimeFromIdentifier(runtimeId)
      for (const d of arr) {
        if (!d?.udid || !d?.name) continue
        result.push({ name: d.name, udid: d.udid, state: d.state ?? 'Unknown', runtime: runtimeName })
      }
    }
    return result
  } catch {
    return null
  }
}

async function listDevices(): Promise<Device[]> {
  const viaJson = await listDevicesViaJson()
  if (viaJson && viaJson.length > 0) return viaJson
  const out = await runSimctl(['list', 'devices'])
  return parseDevicesList(out)
}

async function renameDevice(udid: string, newName: string) {
  await runSimctl(['rename', udid, newName])
}

async function deleteDevice(udid: string) {
  await runSimctl(['delete', udid])
}

async function bootDevice(udid: string) {
  await runSimctl(['boot', udid])
}

async function openSimulatorApp() {
  await execa('open', ['-a', 'Simulator'])
}

async function createDevice(name: string, deviceTypeId: string, runtimeId: string): Promise<string> {
  const stdout = await runSimctl(['create', name, deviceTypeId, runtimeId])
  const udid = stdout.trim()
  return udid
}

function formatDeviceLabel(device: Device): string {
  const stateColor = device.state === 'Booted' ? chalk.green : chalk.gray
  const runtime = device.runtime ? chalk.cyan(` [${device.runtime}]`) : ''
  return `${chalk.bold(styleDeviceName(device.name))} ${chalk.dim(`(${device.udid})`)} ${stateColor(`[${device.state}]`)}${runtime}`
}

function styleDeviceName(name: string): string {
  let styled = name
  // Phrase-level first to avoid overlap
  styled = styled.replace(/\bPro Max\b/gi, (m) => chalk.cyanBright.bold('Pro Max'))
  // Model families
  styled = styled.replace(/\biPhone\b/gi, (m) => chalk.blueBright('iPhone'))
  styled = styled.replace(/\biPad\b/gi, (m) => chalk.magentaBright('iPad'))
  // Tiers and variants
  styled = styled.replace(/\bPro\b/gi, (m) => chalk.cyan('Pro'))
  styled = styled.replace(/\bMax\b/gi, (m) => chalk.cyan('Max'))
  styled = styled.replace(/\bPlus\b/gi, (m) => chalk.cyan('Plus'))
  styled = styled.replace(/\bSE\b/gi, (m) => chalk.yellowBright('SE'))
  styled = styled.replace(/\bmini\b/gi, (m) => chalk.magenta('mini'))
  styled = styled.replace(/\bAir\b/gi, (m) => chalk.magenta('Air'))
  styled = styled.replace(/\bUltra\b/gi, (m) => chalk.redBright('Ultra'))
  // Chip tags inside parentheses, e.g. (M4), (A17 Pro)
  styled = styled.replace(/\(([^)]+)\)/g, (full, inner) => {
    const s = String(inner)
    const isM = /\bM\d+/i.test(s)
    const isA = /\bA\d+/i.test(s)
    const colored = isM ? chalk.greenBright(s) : isA ? chalk.yellowBright(s) : chalk.gray(s)
    return chalk.gray('(') + colored + chalk.gray(')')
  })
  return styled
}

async function promptAction(): Promise<'list' | 'create' | 'boot' | 'rename' | 'delete' | 'exit'> {
  const { action } = await inquirer.prompt<{
    action: 'list' | 'create' | 'boot' | 'rename' | 'delete' | 'exit'
  }>([
    {
      type: 'list',
      name: 'action',
      message: 'What do you want to do?',
      choices: [
        { name: 'List devices', value: 'list' },
        { name: 'Create a device', value: 'create' },
        { name: 'Boot a device', value: 'boot' },
        { name: 'Rename a device', value: 'rename' },
        { name: 'Delete a device', value: 'delete' },
        new inquirer.Separator(),
        { name: 'Exit', value: 'exit' },
      ],
    },
  ])
  return action
}

async function promptSelectDevice(devices: Device[], message: string): Promise<Device> {
  const booted = devices.filter((d) => d.state === 'Booted')
  const others = devices.filter((d) => d.state !== 'Booted')
  const choices: Array<{ name: string; value: string } | InstanceType<typeof inquirer.Separator>> = []
  if (booted.length > 0) {
    choices.push(new inquirer.Separator('―― Booted devices ――'))
    for (const d of booted) choices.push({ name: formatDeviceLabel(d), value: d.udid })
  }
  if (others.length > 0) {
    if (choices.length > 0) choices.push(new inquirer.Separator('―― Other devices ――'))
    for (const d of others) choices.push({ name: formatDeviceLabel(d), value: d.udid })
  }
  const { deviceUdid } = await inquirer.prompt<{ deviceUdid: string }>([
    {
      type: 'list',
      name: 'deviceUdid',
      message,
      pageSize: 20,
      choices,
    },
  ])
  const device = devices.find((d) => d.udid === deviceUdid)!
  return device
}

async function handleList(waitForEnter: boolean = false) {
  const devices = await listDevices()
  if (devices.length === 0) {
    console.log(chalk.yellow('No devices found.'))
    if (waitForEnter) await pauseOrPage('')
    return
  }
  const booted = devices.filter((d) => d.state === 'Booted')
  const others = devices.filter((d) => d.state !== 'Booted')
  const lines: string[] = []
  if (booted.length > 0) {
    lines.push(chalk.bold.cyan('Booted devices'))
    for (const d of booted) lines.push(formatDeviceLabel(d))
  }
  if (others.length > 0) {
    if (booted.length > 0) lines.push('')
    lines.push(chalk.bold.gray('Other devices'))
    for (const d of others) lines.push(formatDeviceLabel(d))
  }
  const output = lines.join('\n')
  if (waitForEnter) await pauseOrPage(output)
  else console.log(output)
}

async function pauseOrPage(text: string) {
  try {
    if (text) {
      await execa(
        'bash',
        [
          '-lc',
          `cat <<'EOF' | less -R
${text}
EOF`,
        ],
        { stdio: 'inherit' },
      )
    } else {
      await inquirer.prompt([{ type: 'input', name: '_', message: '\nPress Enter to continue...' }])
    }
  } catch {
    if (text) console.log(text)
    await inquirer.prompt([{ type: 'input', name: '_', message: '\nPress Enter to continue...' }])
  }
}

async function handleBoot() {
  const devices = await listDevices()
  if (devices.length === 0) {
    console.log(chalk.yellow('No devices to boot.'))
    return
  }
  const target = await promptSelectDevice(devices, 'Select a device to boot')
  await bootDevice(target.udid)
  console.log(chalk.green(`Booted ${target.name}.`))
  const { openSim } = await inquirer.prompt<{ openSim: boolean }>([
    { type: 'confirm', name: 'openSim', message: 'Open Simulator app now?', default: true },
  ])
  if (openSim) await openSimulatorApp()
}

async function handleCreate() {
  const [deviceTypes, runtimesJson] = await Promise.all([getDeviceTypes(), runSimctl(['list', 'runtimes', '--json'])])
  const parsed = (() => {
    try {
      return JSON.parse(runtimesJson) as {
        runtimes?: Array<{ identifier?: string; name?: string; isAvailable?: boolean }>
      }
    } catch {
      return { runtimes: [] as Array<{ identifier?: string; name?: string; isAvailable?: boolean }> }
    }
  })()
  const runtimeChoices = (parsed.runtimes ?? [])
    .filter((r) => r?.identifier && r?.name && (r.isAvailable ?? true))
    .map((r) => ({ name: r.name!, value: r.identifier! }))
  if (deviceTypes.length === 0 || runtimeChoices.length === 0) {
    console.log(chalk.red('Unable to read device types or runtimes.'))
    return
  }
  const { devTypeId } = await inquirer.prompt<{ devTypeId: string }>([
    {
      type: 'list',
      name: 'devTypeId',
      message: 'Select a device type',
      pageSize: 20,
      choices: deviceTypes.map((d) => ({ name: d.name, value: d.identifier })),
    },
  ])
  const { runtimeId } = await inquirer.prompt<{ runtimeId: string }>([
    {
      type: 'list',
      name: 'runtimeId',
      message: 'Select a runtime (OS version)',
      pageSize: 20,
      choices: runtimeChoices,
    },
  ])
  const devTypeName = deviceTypes.find((d) => d.identifier === devTypeId)?.name ?? 'My Device'
  const { name } = await inquirer.prompt<{ name: string }>([
    {
      type: 'input',
      name: 'name',
      message: 'Enter device name',
      default: devTypeName,
      validate: (v) => (v.trim().length > 0 ? true : 'Name cannot be empty'),
    },
  ])
  const udid = await createDevice(name.trim(), devTypeId, runtimeId)
  console.log(chalk.green(`Created device: ${name} (${udid})`))
  const { bootNow } = await inquirer.prompt<{ bootNow: boolean }>([
    { type: 'confirm', name: 'bootNow', message: 'Boot this device now?', default: true },
  ])
  if (bootNow) {
    await bootDevice(udid)
    console.log(chalk.green('Booted successfully.'))
    const { openSim } = await inquirer.prompt<{ openSim: boolean }>([
      { type: 'confirm', name: 'openSim', message: 'Open Simulator app now?', default: true },
    ])
    if (openSim) await openSimulatorApp()
  }
}

async function handleRename() {
  const devices = await listDevices()
  if (devices.length === 0) {
    console.log(chalk.yellow('No devices to rename.'))
    return
  }
  const device = await promptSelectDevice(devices, 'Select a device to rename')
  const { newName } = await inquirer.prompt<{ newName: string }>([
    {
      type: 'input',
      name: 'newName',
      message: `Enter new name for ${device.name}:`,
      validate: (value) => (value.trim().length > 0 ? true : 'Name cannot be empty'),
    },
  ])
  const schema = z.string().min(1).max(120)
  const parsed = schema.safeParse(newName.trim())
  if (!parsed.success) {
    console.error(chalk.red('Invalid name:'), parsed.error.issues[0]?.message ?? '')
    return
  }
  await renameDevice(device.udid, parsed.data)
  console.log(chalk.green('Renamed successfully.'))
}

async function handleDelete() {
  const devices = await listDevices()
  if (devices.length === 0) {
    console.log(chalk.yellow('No devices to delete.'))
    return
  }
  const device = await promptSelectDevice(devices, 'Select a device to delete')
  const { confirm } = await inquirer.prompt<{ confirm: boolean }>([
    {
      type: 'confirm',
      name: 'confirm',
      message: `Delete ${device.name} (${device.udid})? This cannot be undone.`,
      default: false,
    },
  ])
  if (!confirm) return
  await deleteDevice(device.udid)
  console.log(chalk.green('Deleted successfully.'))
}

async function main() {
  const [, , subcommand, ...rest] = process.argv

  try {
    if (!subcommand) {
      // interactive mode
      while (true) {
        const action = await promptAction()
        if (action === 'exit') break
        if (action === 'list') await handleList(true)
        if (action === 'create') await handleCreate()
        if (action === 'boot') await handleBoot()
        if (action === 'rename') await handleRename()
        if (action === 'delete') await handleDelete()
        console.log('\n')
      }
      return
    }

    switch (subcommand) {
      case 'list':
        await handleList()
        break
      case 'create':
        await handleCreate()
        break
      case 'boot': {
        const [udid] = rest
        if (udid) {
          await bootDevice(udid)
          console.log(chalk.green('Booted successfully.'))
        } else {
          await handleBoot()
        }
        break
      }
      case 'rename': {
        const [udid, ...nameParts] = rest
        const newName = nameParts.join(' ').trim()
        if (!udid || !newName) {
          console.log(
            'Usage: simux rename <UDID> "New Name"\nExample: simux rename 5EA6AC19-205C-47B0-A11E-61EE084F2C09 "비회원-01012341234"',
          )
          process.exit(1)
        }
        await renameDevice(udid, newName)
        console.log(chalk.green('Renamed successfully.'))
        break
      }
      case 'delete': {
        const [udid] = rest
        if (!udid) {
          console.log('Usage: simux delete <UDID>')
          process.exit(1)
        }
        await deleteDevice(udid)
        console.log(chalk.green('Deleted successfully.'))
        break
      }
      default:
        console.log('Unknown command. Use one of: list, create, boot, rename, delete')
    }
  } catch (error: unknown) {
    const err = error as { stderr?: string; message?: string }
    const msg = err.stderr || err.message || String(error)
    console.error(chalk.red('Error:'), msg)
    process.exitCode = 1
  }
}

void main()
