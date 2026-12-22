import { ROutlineButton, RSubmitButton } from "@app/components/common/Button/RSubmitButton"
import { Input } from "@app/components/common/Input"
import { InfoMessage } from "@app/components/common/Messages"
import { TextInfo } from "@app/components/common/Messages/TextInfo"
import { Modal } from "@app/components/common/Modal"
import { DBR_REWARDS_HELPER_ABI, F2_ESCROW_ABI } from "@app/config/abis"
import { BURN_ADDRESS } from "@app/config/constants"
import { useAccount } from "@app/hooks/misc"
import { useAppTheme } from "@app/hooks/useAppTheme"
import { useAccountDBR, useAccountF2Markets, useDBRMarkets } from "@app/hooks/useDBR"
import useEtherSWR from "@app/hooks/useEtherSWR"
import { useStakedInFirm } from "@app/hooks/useFirm"
import { usePrices } from "@app/hooks/usePrices"
import { ZapperToken } from "@app/types"
import { claimDbrAndSell } from "@app/util/firm-extra"
import { getBnToNumber, shortenNumber, smartShortNumber } from "@app/util/markets"
import { preciseCommify } from "@app/util/misc"
import { getNetworkConfigConstants } from "@app/util/networks"
import useSWR from "swr"
import { ChevronDownIcon, ChevronRightIcon } from "@chakra-ui/icons"
import { VStack, useDisclosure, Text, Stack, HStack, Select, Slider, SliderTrack, SliderFilledTrack, SliderThumb, Divider, Checkbox, FormControl, FormLabel } from "@chakra-ui/react"
import { useWeb3React } from "@web3-react/core"
import { BigNumber, Contract } from "ethers"
import { isAddress } from "ethers/lib/utils"
import { useEffect, useMemo, useState } from "react"

const { F2_DBR_REWARDS_HELPER } = getNetworkConfigConstants();

export const DbrRewardsModal = ({
    isOpen,
    onClose,
    onSuccess,
    dbrRewardsInfo,
}: {
    isOpen: boolean,
    onClose: () => void,
    onSuccess: () => void,
    dbrRewardsInfo: ZapperToken
}) => {
    const { themeStyles } = useAppTheme();
    const { prices } = usePrices();
    const account = useAccount();
    const { provider } = useWeb3React();
    const [isCustomAddress, setIsCustomAddress] = useState(false);
    const [customAddress, setCustomAddress] = useState('');
    const [authorizedEscrow, setAuthorizedEscrow] = useState('');
    const destinationAddress = isCustomAddress ? customAddress : account;
    const validRecipient = !!destinationAddress && isAddress(destinationAddress) && destinationAddress !== BURN_ADDRESS;
    const { debt } = useAccountDBR(validRecipient ? destinationAddress : account);
    const { markets } = useDBRMarkets();
    const { escrow } = useStakedInFirm(account);
    const { data: claimersData } = useEtherSWR(
        {
            args: !!escrow && escrow !== BURN_ADDRESS ? [
                [escrow, 'claimers', F2_DBR_REWARDS_HELPER],
            ] : [[]],
            abi: F2_ESCROW_ABI,
        }
    );
    const isHelperAllowedAsClaimer = (!!escrow && authorizedEscrow === escrow) || !!claimersData?.[0];
    const accountMarkets = useAccountF2Markets(markets, validRecipient ? destinationAddress : account);
    const marketsWithDebt = useMemo(() => {
        return accountMarkets.filter(m => m.debt > 0).sort((a, b) => b.debt - a.debt);
    }, [accountMarkets.map(m => m.debt).join('-')]);

    const [slippage, setSlippage] = useState('1');
    const [hasRepay, setHasRepay] = useState(false);
    const [marketToRepay, setMarketToRepay] = useState('');
    const [percentageForDola, setPercentageForDola] = useState(100);
    const percentageForDbr = 100 - percentageForDola;
    const [percentageRepay, setPercentageRepay] = useState(100);
    const isValidPercentages = percentageForDola >= 0 && percentageForDola <= 100;
    const dolaPrice = prices ? prices['dola-usd']?.usd : 0;
    const sellBps = percentageForDola * 100;
    const repayBps = hasRepay && sellBps ? percentageRepay * 100 : 0;
    const repayMarket = marketsWithDebt.find(m => m.address === marketToRepay);
    const repayData = repayBps ? [marketToRepay, destinationAddress, repayBps] : [BURN_ADDRESS, BURN_ADDRESS, 0];
    const claimData = (minOut: BigNumber) => [destinationAddress, destinationAddress, BURN_ADDRESS, minOut, sellBps, 0, 0];

    // Simulate the actual fraction of the claim. A sale requires a positive minimum even in a preview.
    const canQuote = isOpen && account && provider && validRecipient && isHelperAllowedAsClaimer && isValidPercentages && sellBps > 0 && (!repayBps || repayMarket);
    const { data: preview, error } = useSWR(canQuote ? ['dbr-claim', account, escrow, destinationAddress, sellBps, marketToRepay, repayBps] : null, async () => {
        const helper = new Contract(F2_DBR_REWARDS_HELPER, DBR_REWARDS_HELPER_ABI, provider!.getSigner());
        const [dolaOut] = await helper.callStatic.claimAndSell(claimData(BigNumber.from(1)), repayData);
        return { dolaOut: dolaOut as BigNumber, timestamp: Date.now() };
    }, { refreshInterval: 30000 });

    const slippageBps = Math.round(Number(slippage) * 100);
    const hasInvalidSlippage = sellBps > 0 && !(slippageBps > 0 && slippageBps < 10000);
    const minOut = sellBps && preview && !hasInvalidSlippage ? preview.dolaOut.mul(10000 - slippageBps).div(10000) : BigNumber.from(0);
    const dolaMinOut = getBnToNumber(minOut);
    const minRepaid = Math.min(dolaMinOut * repayBps / 10000, repayMarket?.debt || 0);
    const hasInvalidMins = sellBps > 0 && (!!error || minOut.isZero());

    const changeSlippage = (e) => {
        setSlippage(e.target.value.replace(/[^0-9.]/, '').replace(/(\..*)\./g, '$1'));
    }

    const authorizeAsClaimer = () => {
        if (!account) return;
        const contract = new Contract(escrow, F2_ESCROW_ABI, provider?.getSigner())
        return contract.setClaimer(F2_DBR_REWARDS_HELPER, true);
    }

    const handleClaim = async () => {
        if (!account || !provider || !validRecipient || !isValidPercentages || hasInvalidMins || hasInvalidSlippage || (repayBps && !repayMarket)) return;
        if (sellBps && (!preview || Date.now() - preview.timestamp > 60000)) throw new Error('Refresh the DBR claim quote');
        return claimDbrAndSell(provider.getSigner(), claimData(minOut), repayData);
    }

    const handleRepaySlider = (percToReinvest: number) => {
        setPercentageRepay(percToReinvest);
    }

    useEffect(() => {
        if (!repayMarket) setMarketToRepay(marketsWithDebt.length === 1 ? marketsWithDebt[0].address : '');
    }, [repayMarket, marketsWithDebt]);

    const cleanTextValue = (value: string) => {
        if (!value) return 0;
        const v = value.replace(/[^0-9]/, '');
        return parseInt(v) || 0;
    }

    return <Modal
        isOpen={isOpen}
        onClose={onClose}
        width="600px"
        maxW="98vw"
        scrollBehavior="inside"
        header={
            <Stack minWidth={24} direction="row" align="center" >
                <Text>
                    Advanced DBR Claim Options
                </Text>
            </Stack>
        }
    >
        <VStack w='full' spacing="8" px="6" py="5" alignItems="flex-start">
            <VStack w='full' spacing="4" alignItems="flex-start">
                <VStack w='full'>
                    <InfoMessage
                        alertProps={{ w: 'full' }}
                        title="Advanced DBR Claim Options:"
                        description="Keep your DBR rewards or sell a portion for DOLA and use the proceeds to repay debt."
                    />
                    <HStack w='full' justify="space-between">
                        <Text>DBR rewards: <b>{smartShortNumber(dbrRewardsInfo.balance)} (~{smartShortNumber(dbrRewardsInfo.balanceUSD, 2, true, true)})</b></Text>
                        {
                            debt > 0 && <Text>{isCustomAddress ? "Recipient debt" : "My total debt"}: {smartShortNumber(debt, 2)} DOLA</Text>
                        }
                    </HStack>
                </VStack>
                <Divider borderColor="#ccc" />
                <VStack w='full' alignItems="flex-start">
                    <Text fontSize="18px" fontWeight="bold">
                        Sell DBR for DOLA:
                    </Text>
                    <HStack w='full' justify="space-between">
                        <Text color="mainTextColorLight" w='123px' cursor="pointer" textDecoration="underline" onClick={() => setPercentageForDola(100)}>
                            Sell all for DOLA
                        </Text>
                        <Text color="mainTextColorLight" cursor="pointer" textDecoration="underline" onClick={() => setPercentageForDola(0)}>
                            Keep all DBR
                        </Text>
                    </HStack>
                    <HStack w='full' justify="space-between">
                        <HStack>
                            <Text>DOLA %</Text>
                            <Input fontSize="14px" _focusVisible={false} border={!isValidPercentages ? '1px solid red' : undefined} py="0" maxH="30px" w='80px' value={percentageForDola} onChange={(e) => setPercentageForDola(cleanTextValue(e.target.value))} />
                        </HStack>
                    </HStack>
                    <Divider borderColor="#ccc" />
                    <Text fontSize="18px" fontWeight="bold">
                        Result:
                    </Text>
                    {
                        isValidPercentages ? <HStack w='full' justify="space-between">
                            <HStack w="110px" alignItems="center" justify="flex-start">
                                <Text color="accentTextColor" fontSize='18px' fontWeight="bold">
                                    DOLA:
                                </Text>
                                <Text fontWeight="bold" fontSize='18px'>{shortenNumber(percentageForDola, 0)}%</Text>
                            </HStack>

                            <HStack w="100px" alignItems="center" justify="flex-end">
                                <Text color="accentTextColor" fontSize='18px' fontWeight="bold">
                                    DBR:
                                </Text>
                                <Text fontWeight="bold" fontSize='18px'>{shortenNumber(percentageForDbr, 0)}%</Text>
                            </HStack>
                        </HStack> : <Text fontWeight="extrabold" color="warning">
                            You cannot sell more than 100% of the DBR
                        </Text>
                    }
                </VStack>
                <VStack alignItems="flex-start" justify="space-between" w='full'>
                    <HStack>
                        <Text>Max. slippage:</Text>
                        <Input _focusVisible={false} border={hasInvalidSlippage ? '1px solid red' : undefined} py="0" maxH="30px" w='80px' value={slippage} onChange={(e) => changeSlippage(e)} />
                    </HStack>
                    <HStack w='full' justify="space-between">
                        <Text>Min. DOLA: <b>{dolaMinOut ? `${smartShortNumber(dolaMinOut, 2, false, true)} (${smartShortNumber(dolaMinOut * dolaPrice, 2, true)})` : '-'}</b></Text>
                        {sellBps > 0 && error && <Text color="warning">Could not quote the DBR sale.</Text>}
                    </HStack>
                </VStack>
                <VStack spacing="0" w='full' alignItems="flex-start">
                    <TextInfo message="If you wish the assets to be transferred or deposited to another account address">
                        <HStack spacing="2" cursor="pointer" onClick={v => !!customAddress ? () => { } : setIsCustomAddress(!isCustomAddress)}>
                            <Text>Recipient address (optional)</Text>
                            {!customAddress ? isCustomAddress ? <ChevronDownIcon /> : <ChevronRightIcon /> : null}
                        </HStack>
                    </TextInfo>
                    <Input fontSize="14px" isInvalid={!!customAddress && !isAddress(customAddress)} display={isCustomAddress ? 'block' : 'none'} w='full' placeholder={account} value={customAddress} onChange={e => setCustomAddress(e.target.value)} />
                </VStack>
                <Divider borderColor="#ccc" />
                {
                    percentageForDola > 0 && marketsWithDebt?.length > 0 && <VStack w='full'>
                        <FormControl display="inline-flex" alignItems="center" w='full'>
                            <Checkbox cursor="pointer" mr="2" id="dbr-rewards-repay-checkbox" onChange={e => { setHasRepay(!hasRepay); }} isChecked={hasRepay}></Checkbox>
                            <FormLabel color="accentTextColor" fontSize='18px' fontWeight="bold" cursor="pointer" m="0" p="0" htmlFor="dbr-rewards-repay-checkbox">
                                Use some DOLA to repay debt?
                            </FormLabel>
                        </FormControl>
                        {
                            hasRepay && <VStack
                                borderLeft={`1px solid #ccc`}
                                borderRight={`1px solid #ccc`}
                                borderBottom={`1px solid #ccc`}
                                borderBottomRadius="md"
                                p="4"
                                w='full'
                                alignItems="flex-start"
                            >
                                {
                                    marketsWithDebt?.length === 1 ?
                                        <Text>Market to repay: {marketsWithDebt[0].name} ({preciseCommify(marketsWithDebt[0].debt, 0)} debt)</Text>
                                        : <Select onChange={(e) => setMarketToRepay(e.target.value)} value={marketToRepay} placeholder='Select a Market to repay debt'>
                                            {
                                                marketsWithDebt.map((m) => {
                                                    return <option key={m.address} value={m.address}>
                                                        {m.name} ({`${preciseCommify(m.debt, 0)} debt`})
                                                    </option>
                                                })
                                            }
                                        </Select>
                                }
                                <VStack spacing="2" w='full' alignItems="flex-start">
                                    <HStack w='full' justify="space-between">
                                        <Text fontWeight="bold" color="accentTextColor">Percentage of the DOLA to use to repay debt:</Text>
                                        <Text fontWeight="bold" color="accentTextColor">{shortenNumber(percentageRepay, 0)}%</Text>
                                    </HStack>
                                    <Slider
                                        value={percentageRepay}
                                        onChange={(v: number) => handleRepaySlider(v)}
                                        min={0}
                                        max={100}
                                        step={1}
                                        aria-label='slider-ex-4'
                                        defaultValue={100}>
                                        <SliderTrack h="10px">
                                            <SliderFilledTrack bg={themeStyles.colors.success} />
                                        </SliderTrack>
                                        <SliderThumb boxSize={6} />
                                    </Slider>
                                    <HStack w='full' justify="space-between">
                                        <Text color="mainTextColorLight" w='123px' cursor="pointer" textDecoration="underline" onClick={() => handleRepaySlider(0)}>
                                            Keep all DOLA
                                        </Text>
                                        <Text color="mainTextColorLight" cursor="pointer" textDecoration="underline" onClick={() => handleRepaySlider(50)}>
                                            50%
                                        </Text>
                                        <Text textAlign="right" color="mainTextColorLight" w='123px' cursor="pointer" textDecoration="underline" onClick={() => handleRepaySlider(100)}>
                                            Use all to repay
                                        </Text>
                                    </HStack>
                                    <HStack w='full' justify="space-between">
                                        <HStack>
                                            <Text>Keeping min.:</Text>
                                            <Text>{dolaMinOut ? `~${preciseCommify(dolaMinOut - minRepaid, 2)}` : '-'}</Text>
                                        </HStack>
                                        <HStack>
                                            <Text>Repaying min. debt:</Text>
                                            <Text>{dolaMinOut && percentageRepay > 0 ? `~${preciseCommify(minRepaid, 2)}` : '-'}</Text>
                                        </HStack>
                                    </HStack>
                                </VStack>
                            </VStack>
                        }
                    </VStack>
                }
            </VStack>
            <VStack alignItems="center" w='full'>
                {
                    !isHelperAllowedAsClaimer ?
                        <RSubmitButton refreshOnSuccess={false} onSuccess={() => setAuthorizedEscrow(escrow || '')} onClick={authorizeAsClaimer} p="6" w='fit-content' fontSize="18px">
                            1/2 - Authorize DBR Rewards Helper
                        </RSubmitButton>
                        :
                        <RSubmitButton onSuccess={onSuccess} refreshOnSuccess={true} disabled={!isValidPercentages || hasInvalidSlippage || hasInvalidMins || (repayBps > 0 && !repayMarket) || (isCustomAddress && (!isAddress(customAddress) || customAddress === BURN_ADDRESS))} onClick={handleClaim} p="6" w='fit-content' fontSize="18px">
                            Confirm
                        </RSubmitButton>
                }
            </VStack>
        </VStack>
    </Modal>
}

export const DbrExtraClaimButtons = ({
    dbrRewardsInfo,
    onSuccess,
}: {
    dbrRewardsInfo: any,
    onSuccess: () => void,
}) => {
    const { isOpen, onClose, onOpen } = useDisclosure();
    return <VStack>
        <ROutlineButton onClick={onOpen} minW='220px' fontSize='16px'>
            Advanced Claim Options
        </ROutlineButton>
        {
            isOpen && <DbrRewardsModal onSuccess={onSuccess} dbrRewardsInfo={dbrRewardsInfo} isOpen={isOpen} onClose={onClose} />
        }
    </VStack>
}